#!/usr/bin/env node
// Copies the third-party files F10 Code downloads at runtime from upstream, or builds them with
// nix/flake.nix, to the f10code bucket at the content-addressed `deps/<sha256>/<name>` its pins
// name, never overwriting one. CI runs this from .github/workflows/f10-mirror.yml.
// Runbook: docs/operations/06_f10-release.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  AUDIO_CPP_ESPEAK_DATA,
  AUDIO_CPP_RUNTIMES,
  AUDIO_CPP_VOICE_CLIPS,
} from "@t3tools/audio-cpp";
import { type MirroredFile, mirroredSource, mirroredUrl } from "@t3tools/shared/distribution";
import { CLOUDFLARED_RELEASE_ASSETS } from "@t3tools/shared/relayClient";
import { PINNED_FILES } from "@t3tools/vm-firecracker/image";

const IMMUTABLE = "Cache-Control: public, max-age=31536000, immutable";

class MirrorError extends Schema.TaggedError<MirrorError>()("MirrorError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Every pinned file, once per bucket key. */
const mirroredFiles = () => {
  const pins: ReadonlyArray<MirroredFile | undefined> = [
    ...Object.values(PINNED_FILES).map((pin) => pin.mirror),
    ...Object.values(CLOUDFLARED_RELEASE_ASSETS),
    ...Object.values(AUDIO_CPP_RUNTIMES),
    AUDIO_CPP_ESPEAK_DATA,
    ...Object.values(AUDIO_CPP_VOICE_CLIPS),
  ];
  const files = new Map<string, MirroredFile & { readonly url: string; readonly key: string }>();
  for (const pin of pins) {
    if (!pin) continue;
    const url = mirroredUrl(pin);
    // The site serves the bucket's keys at the same paths, as it does releases/.
    const key = new URL(url).pathname.slice(1);
    files.set(key, { ...pin, url, key });
  }
  return [...files.values()];
};

const isServed = Effect.fn("mirror.isServed")(function* (url: string) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.head(url).pipe(HttpClientRequest.setHeader("Cache-Control", "no-cache")),
  );
  if (response.status === 404) return false;
  if (response.status >= 200 && response.status < 300) return true;
  return yield* new MirrorError({ detail: `HEAD ${url} answered ${response.status}` });
});

/** Flake outputs built with cargo-auditable, whose embedded dependency list the audit checks. */
const AUDITED_OUTPUTS = new Set(["firecracker", "f10-vm-launch"]);

const flakeDirectory = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("../nix", import.meta.url)),
);

/** Builds the flake output `attribute`, and answers the file in the Nix store it built. */
const nixBuild = Effect.fn("mirror.nixBuild")(function* (attribute: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const flake = yield* flakeDirectory;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "nix",
      [
        "build",
        `path:${flake}#${attribute}`,
        "--no-link",
        "--print-out-paths",
        "--print-build-logs",
      ],
      { stdin: "ignore", stderr: "inherit" },
    ),
  );
  const [output, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new MirrorError({
      detail: `nix build path:${flake}#${attribute} exited with ${exitCode}`,
    });
  }
  return output.trim();
}, Effect.scoped);

/**
 * Downloads `file` from upstream to `work`, or from the bucket when `mirrored`, or builds it with
 * Nix; answers it after checking its sha256.
 */
const fetchFile = Effect.fn("mirror.fetch")(function* (
  file: MirroredFile,
  work: string,
  mirrored = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let local: string;
  if ("nix" in file && !mirrored) {
    local = yield* nixBuild(file.nix);
  } else {
    const url = "upstream" in file && !mirrored ? file.upstream : mirroredUrl(file);
    local = path.join(work, file.sha256);
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    // GitHub's release downloads answer the odd 5xx.
    yield* client.get(url).pipe(
      Effect.flatMap((response) => response.stream.pipe(Stream.run(fs.sink(local)))),
      Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds") }),
    );
  }
  const digest = yield* Digest.Digest;
  const actual = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(local));
  if (actual !== file.sha256) {
    return yield* new MirrorError({
      detail: `${mirroredSource(file)} has sha256 ${actual}, but its pin says ${file.sha256}`,
    });
  }
  return local;
});

/** Runs the flake's `audit` app, `cargo audit bin` with its ignore list, on `files`. */
const audit = Effect.fn("mirror.audit")(function* (files: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const flake = yield* flakeDirectory;
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make("nix", ["run", `path:${flake}#audit`, "--", ...files], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (Number(exitCode) !== 0) {
    return yield* new MirrorError({
      detail:
        "cargo audit failed on the Rust binaries: bump the dependency, or ignore the advisory in nix/flake.nix with the reason",
    });
  }
});

const R2Config = Config.all({
  endpoint: Config.String("F10_R2_ENDPOINT"),
  accessKeyId: Config.Redacted("F10_R2_ACCESS_KEY_ID"),
  secretAccessKey: Config.Redacted("F10_R2_SECRET_ACCESS_KEY"),
  bucket: Config.String("F10_R2_BUCKET").pipe(Config.withDefault("f10code")),
});

const upload = Effect.fn("mirror.upload")(function* (local: string, key: string) {
  const r2 = yield* R2Config;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // rclone reads its remote from the environment, so keys never reach argv or a config file.
  // --immutable fails instead of replacing an object with other bytes.
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "rclone",
      ["copyto", "--immutable", "--header-upload", IMMUTABLE, local, `r2:${r2.bucket}/${key}`],
      {
        env: {
          RCLONE_CONFIG_R2_TYPE: "s3",
          RCLONE_CONFIG_R2_PROVIDER: "Cloudflare",
          RCLONE_CONFIG_R2_NO_CHECK_BUCKET: "true",
          RCLONE_CONFIG_R2_ENDPOINT: r2.endpoint,
          RCLONE_CONFIG_R2_ACCESS_KEY_ID: Redacted.value(r2.accessKeyId),
          RCLONE_CONFIG_R2_SECRET_ACCESS_KEY: Redacted.value(r2.secretAccessKey),
        },
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  if (Number(exitCode) !== 0) {
    return yield* new MirrorError({ detail: `rclone copyto ${key} exited with ${exitCode}` });
  }
});

const mirror = Effect.fn("mirror")(function* (input: {
  readonly dryRun: boolean;
  readonly list: boolean;
}) {
  if (input.list) {
    for (const file of mirroredFiles()) yield* Console.log(file.key);
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "f10-mirror-" });
  // Runs on every pin, mirrored or not, so a new advisory fails the scheduled run too.
  const audited: Array<string> = [];
  for (const file of mirroredFiles()) {
    if (!("nix" in file) || !AUDITED_OUTPUTS.has(file.nix)) continue;
    const served = yield* isServed(file.url);
    audited.push(yield* fetchFile(file, work, served && !input.dryRun));
  }
  yield* audit(audited);
  let uploads = 0;
  for (const file of mirroredFiles()) {
    const served = yield* isServed(file.url);
    if (served && !input.dryRun) {
      yield* Effect.log(`${file.key} is already mirrored`);
      continue;
    }
    // A dry run checks every pin against upstream or its build, mirrored or not.
    const local = yield* fetchFile(file, work);
    if (input.dryRun) {
      yield* Effect.log(
        `${file.key}: ${mirroredSource(file)} matches, ${served ? "already mirrored" : "would upload"}`,
      );
    } else {
      yield* Effect.log(`Uploading ${mirroredSource(file)} to ${file.key}`);
      yield* upload(local, file.key);
      if (!(yield* isServed(file.url))) {
        return yield* new MirrorError({ detail: `${file.url} is not reachable after the upload` });
      }
      uploads += 1;
    }
    if (local.startsWith(work)) yield* fs.remove(local);
  }
  yield* Effect.log(input.dryRun ? "Dry run: nothing uploaded" : `Uploaded ${uploads} file(s)`);
}, Effect.scoped);

const command = Command.make(
  "f10-mirror",
  {
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Check every pin against upstream's bytes or its Nix build, and upload nothing",
      ),
      Flag.withDefault(false),
    ),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription(
        "Print the bucket key of every pin, one per line, for a release's artifacts.json",
      ),
      Flag.withDefault(false),
    ),
  },
  mirror,
).pipe(
  Command.withDescription(
    "Upload each pinned third-party file missing from r2:$F10_R2_BUCKET (default f10code). Needs F10_R2_ENDPOINT, F10_R2_ACCESS_KEY_ID and F10_R2_SECRET_ACCESS_KEY.",
  ),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  NodeRuntime.runMain,
);
