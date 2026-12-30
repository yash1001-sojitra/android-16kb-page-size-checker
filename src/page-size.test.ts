import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { checkPageSize, librarySource, PAGE, readBundlePacking, reportText } from "./page-size";

/** A minimal 64-bit ELF: one LOAD segment, and a RELRO segment when `relroEnd` is given. */
function elf({ align = PAGE, relroEnd, bits = 64 }: { align?: number; relroEnd?: number; bits?: 32 | 64 } = {}) {
  const segments = [{ type: 1, address: 0, memory: 0x9000, align }, ...(relroEnd ? [{ type: 0x6474e552, address: 0x1000, memory: relroEnd - 0x1000, align: 1 }] : [])];
  const bytes = new Uint8Array(64 + 56 * segments.length + 100);
  const data = new DataView(bytes.buffer);
  data.setUint32(0, 0x7f454c46, false);
  bytes[4] = bits === 64 ? 2 : 1;
  bytes[5] = 1;
  data.setBigUint64(32, BigInt(64), true);
  data.setUint16(54, 56, true);
  data.setUint16(56, segments.length, true);
  segments.forEach((segment, i) => {
    const at = 64 + i * 56;
    data.setUint32(at, segment.type, true);
    data.setBigUint64(at + 16, BigInt(segment.address), true);
    data.setBigUint64(at + 40, BigInt(segment.memory), true);
    data.setBigUint64(at + 48, BigInt(segment.align), true);
  });
  return bytes;
}

type File = { name: string; data?: Uint8Array; deflate?: boolean; alignTo?: number };
function zip(files: File[]): Blob {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const { name, data = new Uint8Array(4), deflate, alignTo } of files) {
    const encoded = new TextEncoder().encode(name);
    const body = deflate ? new Uint8Array(deflateRawSync(data)) : data;
    const plain = offset + 30 + encoded.length;
    const extra = alignTo ? (alignTo - (plain % alignTo)) % alignTo : 0;
    const local = new Uint8Array(30 + encoded.length + extra);
    const head = new DataView(local.buffer);
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(26, encoded.length, true);
    head.setUint16(28, extra, true);
    local.set(encoded, 30);
    const record = new Uint8Array(46 + encoded.length);
    const entry = new DataView(record.buffer);
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, deflate ? 8 : 0, true);
    entry.setUint32(20, body.length, true);
    entry.setUint32(24, data.length, true);
    entry.setUint16(28, encoded.length, true);
    entry.setUint32(42, offset, true);
    record.set(encoded, 46);
    parts.push(local, body);
    central.push(record);
    offset += local.length + body.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint32(12, central.reduce((n, part) => n + part.length, 0), true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[]);
}
const manifest: File = { name: "AndroidManifest.xml" };
const lib = (options?: Parameters<typeof elf>[0], file?: Partial<File>): File => ({ name: "lib/arm64-v8a/libx.so", data: elf(options), alignTo: PAGE, ...file });
/** BundleConfig{ optimizations{ uncompress_native_libraries{ …bytes } } } */
const bundleConfig = (...native: number[]) => new Uint8Array([0x12, native.length + 2, 0x12, native.length, ...native]);

describe("checkPageSize", () => {
  it("passes an app without native code", async () => {
    expect((await checkPageSize(zip([manifest]))).verdict).toBe("no-native");
  });

  it("passes aligned libraries and fails 4 KB ones", async () => {
    expect((await checkPageSize(zip([manifest, lib()]))).verdict).toBe("pass");
    expect((await checkPageSize(zip([manifest, lib({ align: 65536 })]))).verdict).toBe("pass");
    const report = await checkPageSize(zip([manifest, lib(), lib({ align: 4096 }, { name: "lib/x86_64/liba.so" })]));
    expect(report.verdict).toBe("fail");
    expect(report.libs[0]).toMatchObject({ name: "liba.so", abi: "x86_64", align: 4096, problems: ["elf"] });
    expect(reportText("a.apk", report)).toContain("lib/x86_64/liba.so: not built for 16 KB (LOAD 4 KB)");
  });

  it("checks zip alignment only for libraries stored uncompressed", async () => {
    expect((await checkPageSize(zip([manifest, lib({}, { alignTo: undefined })]))).libs[0]!.problems).toEqual(["zip"]);
    expect((await checkPageSize(zip([manifest, lib({}, { alignTo: undefined, deflate: true })]))).verdict).toBe("pass");
    expect((await checkPageSize(zip([manifest, lib({ align: 4096 }, { deflate: true })]))).libs[0]!.problems).toContain("elf");
  });

  it("warns about RELRO unless it ends on a 16 KB boundary or with its LOAD segment", async () => {
    expect((await checkPageSize(zip([manifest, lib({ relroEnd: 0x5000 })]))).verdict).toBe("warn");
    expect((await checkPageSize(zip([manifest, lib({ relroEnd: 0x8000 })]))).verdict).toBe("pass");
    expect((await checkPageSize(zip([manifest, lib({ relroEnd: 0x9000 })]))).verdict).toBe("pass");
  });

  it("ignores 32-bit libraries", async () => {
    const report = await checkPageSize(zip([manifest, lib({ align: 4096, bits: 32 }, { name: "lib/armeabi-v7a/libx.so" })]));
    expect(report).toMatchObject({ verdict: "only-32-bit", libs32: 1, libs: [] });
  });

  it("doesn't call a library ready when it can't read it", async () => {
    expect((await checkPageSize(zip([manifest, lib({}, { data: new Uint8Array(200) })]))).verdict).toBe("warn");
  });

  it("reads an app bundle's packing instead of its zip offsets", async () => {
    const bundle = (config: Uint8Array) => checkPageSize(zip([{ name: "BundleConfig.pb", data: config, deflate: true }, lib({}, { name: "base/lib/arm64-v8a/libx.so", alignTo: undefined })]));
    expect(await bundle(bundleConfig(0x08, 1, 0x10, 2))).toMatchObject({ kind: "aab", verdict: "pass", packing: "16k" });
    expect(await bundle(bundleConfig(0x08, 1, 0x10, 1))).toMatchObject({ verdict: "fail", packing: "4k" });
    expect(readBundlePacking(bundleConfig(0x08, 1))).toBe("4k");
    expect(readBundlePacking(bundleConfig())).toBe("compressed");
    expect(readBundlePacking(new Uint8Array())).toBe("4k");
  });

  it("looks inside split APK archives", async () => {
    const split = new Uint8Array(await zip([manifest, lib({ align: 4096 })]).arrayBuffer());
    for (const deflate of [true, false]) {
      const report = await checkPageSize(zip([{ name: "splits/arm64.apk", data: split, deflate }]));
      expect(report).toMatchObject({ kind: "apks", verdict: "fail" });
      expect(report.libs[0]!.path).toBe("splits/arm64.apk/lib/arm64-v8a/libx.so");
    }
  });

  it("explains files it can't use", async () => {
    await expect(checkPageSize(new Blob(["hello"]))).rejects.toThrow("doesn't look like an Android app");
    await expect(checkPageSize(zip([{ name: "photo.png" }]))).rejects.toThrow("no Android app");
  });

  it("names the source of common libraries", () => {
    expect(librarySource("libflutter.so")).toBe("Flutter engine");
    expect(librarySource("libmine.so")).toBeNull();
  });
});
