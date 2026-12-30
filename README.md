# Android 16 KB page size checker

Checks whether an Android app supports 16 KB memory pages, and lists the native libraries that don't.

**Use it online:** [truelaunch.app/tools/16kb-page-size-checker](https://truelaunch.app/tools/16kb-page-size-checker). Your file stays on your device.

Google's [16 KB page size documentation](https://developer.android.com/guide/practices/page-sizes) says that from February 1, 2027 you can't release updates that don't support 16 KB pages, if the app targets Android 15 (API level 35) or higher.

This repository has the code behind that page: one TypeScript file with no dependencies. It reads only the parts of the file it needs, so large apps are checked quickly.

## Ask an AI to check your app

Open your Android project in an AI coding assistant that can run commands, such as Claude Code, Cursor, Codex or Gemini CLI, and paste this:

```text
Check if my Android app supports 16 KB memory pages, using this tool:
https://github.com/yash1001-sojitra/android-16kb-page-size-checker

1. Find my newest release .apk or .aab. If you can't find one, ask me.
2. Clone the tool into a temporary folder outside my project and read check.mjs and src/page-size.ts.
   It needs Node 22.18 or higher, and no npm install.
3. Run: node check.mjs "<full path to my file>"
4. Tell me in plain words if my app is ready. For each library with a problem, say what's wrong, which SDK or
   plugin it comes from, and the smallest fix. Say so if you're not sure.

Don't change my project until I agree, and don't upload my app anywhere.
```

No AI assistant? Use the [online checker](https://truelaunch.app/tools/16kb-page-size-checker).

## Use it from the command line

```sh
node check.mjs app-release.apk
```

It needs Node 22.18 or higher, and no install. The exit code is 1 when the app isn't ready, so it also works in CI.

## What it checks

It looks at 64-bit libraries (`arm64-v8a` and `x86_64`) in `.apk`, `.aab`, `.apks`, `.xapk` and `.apkm` files.

| Check | Fails or warns when | Usual fix |
| --- | --- | --- |
| `elf` | A LOAD segment is aligned to less than 16 KB | Update the SDK, or rebuild with NDK r28 or higher |
| `zip` | An uncompressed library in an APK doesn't start on a 16 KB boundary | Android Gradle Plugin 8.5.1 or higher |
| `relro` (warning) | The RELRO region ends partway through a 16 KB page | Update the library and test it on a 16 KB emulator |

For app bundles, it reads the alignment in `BundleConfig.pb` instead of the zip offsets.

## Use it in code

`checkPageSize` takes any `Blob`, so a `File` from a file input works in the browser. In Node:

```ts
import { openAsBlob } from "node:fs";
import { checkPageSize, reportText } from "./src/page-size.ts";

const report = await checkPageSize(await openAsBlob("app-release.apk"));
console.log(reportText("app-release.apk", report));
process.exitCode = report.verdict === "fail" ? 1 : 0;
```

`report.verdict` is `pass`, `warn`, `fail`, `no-native` (no `.so` files) or `only-32-bit`.

## Limits

- A pass means the libraries are aligned. Native code can still assume 4 KB pages, so test once on an emulator with a 16 KB system image.
- 32-bit libraries are counted but not checked.
- APK results were compared with `zipalign` and `llvm-readelf`. App bundle support is only tested with generated files so far. If `bundletool` disagrees with it, please open an issue.
- Zip64 files aren't supported.

## Run the tests

```sh
npm install
npm test
```

## License

[MIT](LICENSE)
