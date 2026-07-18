import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const manifest = JSON.parse(
  readFileSync(path.join(packageRoot, "package.json"), "utf8"),
);
const outputDirectory = path.resolve(process.argv[2] ?? packageRoot);
const sourceDateEpoch = Number(process.env.SOURCE_DATE_EPOCH);

if (!Number.isSafeInteger(sourceDateEpoch) || sourceDateEpoch < 0) {
  throw new Error(
    "SOURCE_DATE_EPOCH must be a non-negative integer for deterministic packing",
  );
}

const archiveName = `${manifest.name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`;
const temporaryRoot = mkdtempSync(
  path.join(tmpdir(), "copilotkit-react-core-pack-"),
);
const rawDirectory = path.join(temporaryRoot, "raw");
const stagingDirectory = path.join(temporaryRoot, "staging");
mkdirSync(rawDirectory);
mkdirSync(stagingDirectory);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: packageRoot,
    encoding: "utf8",
    stdio: "pipe",
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      [
        `${command} ${args.join(" ")} failed with exit code ${result.status}`,
        result.stdout,
        result.stderr,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return result;
}

function sortObject(value) {
  if (Array.isArray(value)) {
    return value.map(sortObject);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([key, entry]) => [key, sortObject(entry)]),
    );
  }
  return value;
}

function collectFiles(directory, relativeDirectory = "") {
  const entries = readdirSync(directory, { withFileTypes: true }).sort(
    (left, right) => left.name.localeCompare(right.name, "en"),
  );
  const files = [];
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(absolutePath, relativePath));
    } else {
      files.push(relativePath);
    }
  }
  return files;
}

run("pnpm", ["pack", "--pack-destination", rawDirectory]);
run("tar", [
  "-xzf",
  path.join(rawDirectory, archiveName),
  "-C",
  stagingDirectory,
]);

const packedManifestPath = path.join(
  stagingDirectory,
  "package",
  "package.json",
);
const packedManifest = JSON.parse(readFileSync(packedManifestPath, "utf8"));
writeFileSync(
  packedManifestPath,
  `${JSON.stringify(sortObject(packedManifest), null, 2)}\n`,
);

const files = collectFiles(stagingDirectory);
const timestamp = new Date(sourceDateEpoch * 1000);
for (const file of files) {
  const absolutePath = path.join(stagingDirectory, file);
  const stat = lstatSync(absolutePath);
  if (!stat.isSymbolicLink()) {
    utimesSync(absolutePath, timestamp, timestamp);
    chmodSync(absolutePath, stat.mode);
  }
}

mkdirSync(outputDirectory, { recursive: true });
const temporaryArchive = path.join(temporaryRoot, archiveName);
const temporaryTar = path.join(temporaryRoot, `${archiveName}.tar`);
run(
  "tar",
  [
    "-cf",
    temporaryTar,
    "--format",
    "ustar",
    "--no-xattrs",
    "-C",
    stagingDirectory,
    ...files,
  ],
  {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  },
);
writeFileSync(
  temporaryArchive,
  gzipSync(readFileSync(temporaryTar), { level: 9 }),
);

const outputArchive = path.join(outputDirectory, archiveName);
renameSync(temporaryArchive, outputArchive);
const sha256 = createHash("sha256")
  .update(readFileSync(outputArchive))
  .digest("hex");
rmSync(temporaryRoot, { recursive: true, force: true });
console.log(`${sha256}  ${outputArchive}`);
