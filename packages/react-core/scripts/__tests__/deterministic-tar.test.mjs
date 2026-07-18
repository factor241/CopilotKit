import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { describe, it } from "node:test";
import { createDeterministicTarGzip } from "../deterministic-tar.mjs";

function readString(header, offset, length) {
  return header
    .subarray(offset, offset + length)
    .toString("utf8")
    .split("\0", 1)[0]
    .trimEnd();
}

function readOctal(header, offset, length) {
  const value = readString(header, offset, length).trim();
  return value === "" ? 0 : Number.parseInt(value, 8);
}

function inspectTar(tar) {
  const entries = [];
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    entries.push({
      path: prefix ? `${prefix}/${name}` : name,
      mode: readOctal(header, 100, 8),
      uid: readOctal(header, 108, 8),
      gid: readOctal(header, 116, 8),
      mtime: readOctal(header, 136, 12),
      uname: readString(header, 265, 32),
      gname: readString(header, 297, 32),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

describe("createDeterministicTarGzip", () => {
  it("normalizes order, ownership, mode, mtime, and gzip metadata", () => {
    const sourceDateEpoch = 1_784_227_404;
    const first = createDeterministicTarGzip(
      [
        {
          path: "package/z.txt",
          content: Buffer.from("z"),
          mode: 0o777,
          uid: 501,
          gid: 20,
          uname: "first-user",
          gname: "staff",
        },
        {
          path: "package/a.txt",
          content: Buffer.from("a"),
          mode: 0o600,
          uid: 502,
          gid: 80,
          uname: "second-user",
          gname: "admin",
        },
      ],
      { sourceDateEpoch },
    );
    const second = createDeterministicTarGzip(
      [
        {
          path: "package/a.txt",
          content: Buffer.from("a"),
          mode: 0o400,
          uid: 999,
          gid: 999,
          uname: "other-host",
          gname: "other-group",
        },
        {
          path: "package/z.txt",
          content: Buffer.from("z"),
          mode: 0o700,
          uid: 998,
          gid: 998,
          uname: "other-host",
          gname: "other-group",
        },
      ],
      { sourceDateEpoch },
    );

    assert.deepEqual(first, second);
    assert.deepEqual([...first.subarray(4, 8)], [0, 0, 0, 0]);

    const entries = inspectTar(gunzipSync(first));
    assert.deepEqual(
      entries.map((entry) => entry.path),
      ["package/a.txt", "package/z.txt"],
    );
    for (const entry of entries) {
      assert.equal(entry.mode, 0o644);
      assert.equal(entry.uid, 0);
      assert.equal(entry.gid, 0);
      assert.equal(entry.mtime, sourceDateEpoch);
      assert.equal(entry.uname, "root");
      assert.equal(entry.gname, "root");
    }
  });
});
