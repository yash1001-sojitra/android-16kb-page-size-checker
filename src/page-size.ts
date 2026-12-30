/**
 * Checks whether an Android app supports 16 KB memory pages, in the browser: nothing is uploaded, and only the few
 * kilobytes that matter are read from the file. The rules are Google's
 * (https://developer.android.com/guide/practices/page-sizes), for 64-bit libraries only:
 *  1. ELF: every LOAD segment is aligned to 16 KB (2**14) or more.
 *  2. ZIP: a library stored uncompressed in an APK starts on a 16 KB boundary (`zipalign -c -P 16`). An App Bundle
 *     says how Google Play should pack them in BundleConfig.pb instead (`bundletool dump config`).
 *  3. RELRO: the read-only region ends on a 16 KB boundary, or together with its LOAD segment. Reported as a warning.
 */
export const PAGE = 16384;

export type Problem = "elf" | "zip" | "relro";
export type NativeLib = {
  path: string;
  name: string;
  abi: string;
  /** The smallest LOAD alignment in bytes; null when the file isn't a readable 64-bit ELF library. */
  align: number | null;
  problems: Problem[];
};
export type BundlePacking = "16k" | "4k" | "64k" | "compressed";
export type Verdict = "no-native" | "only-32-bit" | "pass" | "warn" | "fail";
export type PageSizeReport = { kind: "apk" | "aab" | "apks"; verdict: Verdict; libs: NativeLib[]; libs32: number; packing: BundlePacking | null };

/** A problem with the file itself; the message is written for the person using the tool. */
export class PageSizeError extends Error {}

type Entry = { name: string; method: number; compressedSize: number; size: number; headerOffset: number };

const view = async (blob: Blob, start: number, end: number) => new DataView(await blob.slice(start, end).arrayBuffer());

async function readEntries(file: Blob): Promise<Entry[]> {
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await view(file, tailStart, file.size);
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new PageSizeError("This doesn't look like an Android app file. Choose an .apk or .aab.");
  const size = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  if (offset === 0xffffffff || offset + size > file.size) throw new PageSizeError("This file is damaged or too large to read. Try building it again.");

  const directory = await view(file, offset, offset + size);
  const decoder = new TextDecoder();
  const entries: Entry[] = [];
  for (let at = 0; at + 46 <= directory.byteLength && directory.getUint32(at, true) === 0x02014b50; ) {
    const nameLength = directory.getUint16(at + 28, true);
    if (at + 46 + nameLength > directory.byteLength) break;
    entries.push({
      name: decoder.decode(new Uint8Array(directory.buffer, at + 46, nameLength)),
      method: directory.getUint16(at + 10, true),
      compressedSize: directory.getUint32(at + 20, true),
      size: directory.getUint32(at + 24, true),
      headerOffset: directory.getUint32(at + 42, true),
    });
    at += 46 + nameLength + directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
  }
  return entries;
}

/** Where the entry's data starts in the file (the local header has its own name and padding lengths). */
async function dataOffset(file: Blob, entry: Entry): Promise<number> {
  const header = await view(file, entry.headerOffset, entry.headerOffset + 30);
  if (header.byteLength < 30 || header.getUint32(0, true) !== 0x04034b50) throw new PageSizeError("This file is damaged. Try building it again.");
  return entry.headerOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
}

const inflate = (data: Blob) => data.stream().pipeThrough(new DecompressionStream("deflate-raw"));

/** The first `count` bytes of an entry, unpacking no more than needed. */
async function readHead(data: Blob, method: number, count: number): Promise<Uint8Array> {
  if (method === 0) return new Uint8Array(await data.slice(0, count).arrayBuffer());
  const reader = inflate(data).getReader();
  const out = new Uint8Array(count);
  let filled = 0;
  while (filled < count) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value.subarray(0, count - filled);
    out.set(part, filled);
    filled += part.length;
  }
  await reader.cancel().catch(() => undefined);
  return out.subarray(0, filled);
}

const PT_LOAD = 1;
const PT_GNU_RELRO = 0x6474e552;
const HEAD = 65_536;

/** LOAD alignment and RELRO from the start of a 64-bit little-endian ELF file; null when it isn't one. */
export function readElf(head: Uint8Array): { align: number; relroOk: boolean } | null {
  if (head.length < 64) return null;
  const elf = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (elf.getUint32(0, false) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1) return null;
  const table = Number(elf.getBigUint64(32, true));
  const entrySize = elf.getUint16(54, true);
  const count = elf.getUint16(56, true);
  if (entrySize < 56 || table + entrySize * count > head.length) return null;

  const segments = Array.from({ length: count }, (_, i) => {
    const at = table + i * entrySize;
    const field = (offset: number) => Number(elf.getBigUint64(at + offset, true));
    return { type: elf.getUint32(at, true), address: field(16), memory: field(40), align: field(48) };
  });
  const loads = segments.filter((segment) => segment.type === PT_LOAD);
  if (!loads.length) return null;
  const relroOk = segments
    .filter((segment) => segment.type === PT_GNU_RELRO)
    .every((relro) => {
      const end = relro.address + relro.memory;
      return end % PAGE === 0 || loads.some((load) => load.address <= relro.address && load.address + load.memory === end);
    });
  return { align: Math.min(...loads.map((load) => load.align)), relroOk };
}

/** Reads the fields of one protobuf message; enough for BundleConfig.pb. */
function protoFields(bytes: Uint8Array): Map<number, number | Uint8Array> {
  const fields = new Map<number, number | Uint8Array>();
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; at < bytes.length; shift += 7) {
      const byte = bytes[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) break;
    }
    return value;
  };
  while (at < bytes.length) {
    const tag = varint();
    const wire = tag & 7;
    if (wire === 0) fields.set(tag >>> 3, varint());
    else if (wire === 2) {
      const length = varint();
      fields.set(tag >>> 3, bytes.subarray(at, at + length));
      at += length;
    } else if (wire === 5) at += 4;
    else if (wire === 1) at += 8;
    else break;
  }
  return fields;
}

/** BundleConfig.optimizations(2).uncompress_native_libraries(2){ enabled = 1, alignment = 2 }, from bundletool's config.proto. */
export function readBundlePacking(config: Uint8Array): BundlePacking {
  const optimizations = protoFields(config).get(2);
  const native = optimizations instanceof Uint8Array ? protoFields(optimizations).get(2) : undefined;
  // Not set at all: bundletool stores libraries uncompressed, with 4 KB alignment.
  if (!(native instanceof Uint8Array)) return "4k";
  const fields = protoFields(native);
  if (!fields.get(1)) return "compressed";
  return fields.get(2) === 2 ? "16k" : fields.get(2) === 3 ? "64k" : "4k";
}

const LIB = /(?:^|\/)lib\/([^/]+)\/([^/]+\.so)$/;
const ABIS_64 = new Set(["arm64-v8a", "x86_64"]);

async function checkArchive(file: Blob, entries: Entry[], checkZip: boolean, prefix = ""): Promise<{ libs: NativeLib[]; libs32: number }> {
  const libs: NativeLib[] = [];
  let libs32 = 0;
  for (const entry of entries) {
    const match = LIB.exec(entry.name);
    if (!match) continue;
    const [, abi, name] = match as unknown as [string, string, string];
    if (!ABIS_64.has(abi)) {
      libs32++;
      continue;
    }
    const start = await dataOffset(file, entry);
    const elf = readElf(await readHead(file.slice(start, start + entry.compressedSize), entry.method, Math.min(HEAD, entry.size)));
    const problems: Problem[] = [];
    if (elf && (elf.align < PAGE || elf.align % PAGE !== 0)) problems.push("elf");
    else if (elf && !elf.relroOk) problems.push("relro");
    if (checkZip && entry.method === 0 && start % PAGE !== 0) problems.push("zip");
    libs.push({ path: prefix + entry.name, name, abi, align: elf?.align ?? null, problems });
  }
  return { libs, libs32 };
}

export async function checkPageSize(file: Blob): Promise<PageSizeReport> {
  const entries = await readEntries(file);
  const config = entries.find((entry) => entry.name === "BundleConfig.pb");
  const apks = entries.filter((entry) => entry.name.endsWith(".apk") && !entry.name.startsWith("assets/") && !entry.name.startsWith("res/"));
  let kind: PageSizeReport["kind"] = "apk";
  let packing: BundlePacking | null = null;
  let libs: NativeLib[] = [];
  let libs32 = 0;

  if (config) {
    kind = "aab";
    const start = await dataOffset(file, config);
    packing = readBundlePacking(await readHead(file.slice(start, start + config.compressedSize), config.method, config.size));
    ({ libs, libs32 } = await checkArchive(file, entries, false));
  } else if (entries.some((entry) => entry.name === "AndroidManifest.xml")) {
    ({ libs, libs32 } = await checkArchive(file, entries, true));
  } else if (apks.length) {
    // .apks, .xapk and .apkm: a ZIP of split APKs.
    kind = "apks";
    for (const apk of apks) {
      const start = await dataOffset(file, apk);
      const data = file.slice(start, start + apk.compressedSize);
      const inner = apk.method === 0 ? data : await new Response(inflate(data)).blob();
      const found = await checkArchive(inner, await readEntries(inner), true, `${apk.name}/`);
      libs.push(...found.libs);
      libs32 += found.libs32;
    }
  } else {
    throw new PageSizeError("There's no Android app in this file. Choose the .apk or .aab you upload to Google Play.");
  }

  const has = (problem: Problem) => libs.some((lib) => lib.problems.includes(problem));
  let verdict: Verdict;
  if (!libs.length) verdict = libs32 ? "only-32-bit" : "no-native";
  else if (has("elf") || has("zip") || packing === "4k") verdict = "fail";
  else verdict = has("relro") || libs.some((lib) => lib.align === null) ? "warn" : "pass";

  const rank = (lib: NativeLib) => (lib.problems.includes("elf") ? 0 : lib.problems.includes("zip") ? 1 : lib.problems.length ? 2 : lib.align === null ? 3 : 4);
  libs.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.abi.localeCompare(b.abi));
  return { kind, verdict, libs, libs32, packing };
}

/** Where well-known libraries come from, so people know what to update. Matched on the file name. */
const SOURCES: [RegExp, string][] = [
  [/^libflutter\.so$/, "Flutter engine"],
  [/^libapp\.so$/, "your compiled Dart code (Flutter)"],
  [/^lib(reactnative|react_.*|jsi|hermes.*|fbjni|yoga)\.so$/, "React Native"],
  [/^lib(unity|il2cpp|main)\.so$/, "Unity"],
  [/^lib(UE4|Unreal)\.so$/, "Unreal Engine"],
  [/^libgodot_android\.so$/, "Godot"],
  [/^libc\+\+_shared\.so$/, "the Android NDK"],
  [/^libcrashlytics.*\.so$/, "Firebase Crashlytics NDK"],
  [/^libsentry.*\.so$/, "Sentry"],
  [/^librealm.*\.so$/, "Realm"],
  [/^libsqlcipher\.so$/, "SQLCipher"],
  [/^libmmkv\.so$/, "MMKV"],
  [/^lib(imagepipeline|native-imagetranscoder|native-filters|gifimage|static-webp)\.so$/, "Fresco"],
  [/^libtensorflowlite.*\.so$/, "TensorFlow Lite"],
  [/^libbarhopper_v\d\.so$/, "ML Kit barcode scanning"],
  [/^libdatastore_shared_counter\.so$/, "Jetpack DataStore"],
  [/^lib(image_processing_util_jni|surface_util_jni)\.so$/, "CameraX"],
  [/^libandroidx\.graphics\.path\.so$/, "Jetpack Compose"],
  [/^lib(avcodec|avformat|avutil|swscale|swresample|ffmpegkit.*)\.so$/, "FFmpeg"],
  [/^libopencv_java\d\.so$/, "OpenCV"],
];
export const librarySource = (name: string) => SOURCES.find(([pattern]) => pattern.test(name))?.[1] ?? null;

export const alignLabel = (align: number | null) => (align === null ? "Unreadable" : align >= 1024 ? `${align / 1024} KB` : `${align} bytes`);

const PROBLEM_TEXT: Record<Problem, string> = { elf: "not built for 16 KB", zip: "not 16 KB zip-aligned", relro: "RELRO may crash on 16 KB" };

/** Plain-text report to paste into an issue or send to an SDK maker. */
export function reportText(fileName: string, report: PageSizeReport): string {
  const failing = report.libs.filter((lib) => lib.problems.length);
  const lines = [`16 KB page size check: ${fileName}`, `Result: ${{ pass: "ready", "no-native": "ready (no native code)", "only-32-bit": "no 64-bit libraries", warn: "check the warnings", fail: "not ready" }[report.verdict]}`];
  if (report.packing === "4k") lines.push("App bundle asks for 4 KB zip alignment (needs AGP 8.5.1 or higher).");
  if (failing.length) lines.push("", ...failing.map((lib) => `- ${lib.path}: ${lib.problems.map((p) => PROBLEM_TEXT[p]).join(", ")} (LOAD ${alignLabel(lib.align)})`));
  return lines.join("\n");
}
