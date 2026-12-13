import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { normalizeApkPaths } from './normalize-apk-paths.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const toolRoot = path.resolve(project, '../.tmp/android-beta-tools');
function oneDirectory(root, probe) {
  const hit = existsSync(root) && readdirSync(root).map(name => path.join(root, name)).find(dir => existsSync(path.join(dir, probe)));
  if (!hit) throw new Error(`Missing Android tool: ${probe}. See mobile/README.md.`);
  return hit;
}
const javaHome = process.env.JAVA_HOME || oneDirectory(path.join(toolRoot, 'jdk'), 'bin/java.exe');
const platform = process.env.YOUYU_ANDROID_PLATFORM || oneDirectory(path.join(toolRoot, 'platform'), 'android.jar');
const buildTools = process.env.YOUYU_ANDROID_BUILD_TOOLS || oneDirectory(path.join(toolRoot, 'build-tools'), 'aapt2.exe');
const androidJar = path.join(platform, 'android.jar');
const personal = process.argv.includes('--personal-screenshots');
const build = path.join(project, 'mobile/android-build', personal ? 'personal-screenshots' : 'beta');
const source = path.join(project, 'mobile/android');
const web = path.join(project, 'mobile-dist');
const output = path.join(project, 'outputs', personal ? 'private' : 'beta');
const signature = path.join(source, 'signing/youyu-beta-debug.keystore');
const originalPackage = 'com.youyu.ledger.beta';
const packageId = personal ? 'com.youyu.ledger.preview' : originalPackage;
const version = '0.2.7';
const env = { ...process.env, JAVA_HOME: javaHome, PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH}` };
delete env.YOUYU_SCREENSHOT_DEEPSEEK_KEY;
function run(executable, args, cwd = project) {
  const portableArgs = args.map(arg => path.isAbsolute(arg) ? path.relative(cwd, arg) : arg);
  const result = spawnSync(executable, portableArgs, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Android build failed: ${path.basename(executable)}`);
}
function files(root, extension) {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(path.join(root, entry.name), extension) : entry.name.endsWith(extension) ? [path.join(root, entry.name)] : []);
}
if (!existsSync(path.join(web, 'index.html'))) throw new Error('Build mobile web assets first.');
for (const directory of [build, output, path.dirname(signature), path.join(build, 'assets/web'), path.join(build, 'generated'), path.join(build, 'classes'), path.join(build, 'dex')]) mkdirSync(directory, { recursive: true });
for (const relative of ['assets/web', 'generated', 'classes', 'dex', 'asset-test', 'source']) {
  const target = path.resolve(build, relative);
  if (!target.startsWith(build + path.sep)) throw new Error('Build staging path outside project');
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
}
cpSync(web, path.join(build, 'assets/web'), { recursive: true });
const staging = path.join(build, 'source');
cpSync(path.join(source, 'res'), path.join(staging, 'res'), { recursive: true });
for (const input of files(path.join(source, 'src'), '.java')) {
  writeFileSync(path.join(staging, path.basename(input)), readFileSync(input, 'utf8').replaceAll(originalPackage, packageId));
}
const manifest = readFileSync(path.join(source, 'AndroidManifest.xml'), 'utf8')
  .replace(originalPackage, packageId)
  .replace(/android:versionCode="[^"]+"/, 'android:versionCode="11"')
  .replace(/android:versionName="[^"]+"/, `android:versionName="${version}-beta"`)
  .replace('有余·内测', personal ? '有余·截图预览' : '有余·内测');
writeFileSync(path.join(staging, 'AndroidManifest.xml'), manifest);
if (personal) {
  const key = process.env.YOUYU_SCREENSHOT_DEEPSEEK_KEY?.trim();
  if (!key || !/^sk-[A-Za-z0-9_-]{16,120}$/.test(key)) throw Error('Missing personal DeepSeek key in the private environment file');
  const raw = path.join(staging, 'res/raw');
  mkdirSync(raw, { recursive: true });
  writeFileSync(path.join(raw, 'youyu_capture_key.txt'), key, { mode: 0o600 });
}
run(path.join(buildTools, 'aapt2.exe'), ['compile', '--dir', path.join(staging, 'res'), '-o', path.join(build, 'compiled-res.zip')]);
run(path.join(buildTools, 'aapt2.exe'), ['link', '-o', path.join(build, 'unsigned.apk'), '--manifest', path.join(staging, 'AndroidManifest.xml'), '-I', androidJar, '--java', path.join(build, 'generated'), '-A', path.join(build, 'assets'), '--min-sdk-version', '26', '--target-sdk-version', '35', path.join(build, 'compiled-res.zip')]);
run(path.join(javaHome, 'bin/javac.exe'), ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-classpath', androidJar, '-d', path.join(build, 'classes'), ...files(staging, '.java'), ...files(path.join(build, 'generated'), '.java')]);
run(path.join(javaHome, 'bin/java.exe'), ['-cp', path.join(buildTools, 'lib/d8.jar'), 'com.android.tools.r8.D8', '--lib', androidJar, '--min-api', '26', '--output', path.join(build, 'dex'), ...files(path.join(build, 'classes'), '.class')]);
// AAPT adds dex without rewriting AAPT2's existing resource/asset ZIP entries.
run(path.join(buildTools, 'aapt.exe'), ['add', path.join(build, 'unsigned.apk'), 'classes.dex'], path.join(build, 'dex'));
normalizeApkPaths(path.join(build, 'unsigned.apk'));
run(path.join(buildTools, 'zipalign.exe'), ['-f', '4', path.join(build, 'unsigned.apk'), path.join(build, 'aligned.apk')]);
if (!existsSync(signature)) run(path.join(javaHome, 'bin/keytool.exe'), ['-genkeypair', '-keystore', signature, '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey', '-dname', 'CN=Youyu Android Beta,OU=Internal Testing,O=Youyu,C=CN', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000']);
const apk = path.join(build, 'youyu-beta.apk');
run(path.join(javaHome, 'bin/java.exe'), ['-jar', path.join(buildTools, 'lib/apksigner.jar'), 'sign', '--ks', signature, '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', apk, path.join(build, 'aligned.apk')]);
run(path.join(javaHome, 'bin/java.exe'), ['-jar', path.join(buildTools, 'lib/apksigner.jar'), 'verify', '--verbose', '--print-certs', apk]);
run(path.join(buildTools, 'zipalign.exe'), ['-c', '4', apk]);
run(path.join(buildTools, 'aapt.exe'), ['dump', 'badging', apk]);
const smoke = path.join(staging, 'BundledAssetsSmokeTest.java');
writeFileSync(smoke, readFileSync(path.join(project, 'tests/android/BundledAssetsSmokeTest.java'), 'utf8').replaceAll(originalPackage, packageId));
run(path.join(javaHome, 'bin/javac.exe'), ['-encoding', 'UTF-8', '-d', path.join(build, 'asset-test'), path.join(staging, 'BundledAssets.java'), smoke]);
run(path.join(javaHome, 'bin/java.exe'), ['-cp', path.join(build, 'asset-test'), `${packageId}.BundledAssetsSmokeTest`, apk]);
const deliveredApk = path.join(output, personal ? `有余-截图记账-个人测试-${version}.apk` : `有余-安卓内测-${version}.apk`);
copyFileSync(apk, deliveredApk);
const hash = createHash('sha256').update(readFileSync(apk)).digest('hex');
writeFileSync(path.join(output, 'SHA256.txt'), `${hash}  ${path.basename(deliveredApk)}\n`);
console.log(`APK ready: ${deliveredApk}`);
