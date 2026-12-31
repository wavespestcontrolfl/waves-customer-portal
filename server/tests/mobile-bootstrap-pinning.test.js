const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');

describe('native customer-app bootstrap reproducibility', () => {
  for (const script of ['bootstrap-ios.sh', 'bootstrap-android.sh']) {
    test(`${script} installs from the committed lockfile`, () => {
      const source = fs.readFileSync(path.join(root, 'scripts/mobile', script), 'utf8');
      expect(source).toMatch(/^npm ci$/m);
      expect(source).not.toContain('@latest');
      expect(source).not.toMatch(/^npm install\b/m);
      expect(source).toContain('if [ "${CI:-}" = "true" ]');
    });
  }

  test('the iOS app lists the portal as its app-bound domain so the offline copy installs', () => {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'client/capacitor.config.json'), 'utf8'));
    expect(config.ios.limitsNavigationsToAppBoundDomains).toBe(true);
    expect(new URL(config.server.url).hostname).toBe('portal.wavespestcontrol.com');
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    // The plist domain is derived from server.url, not typed a second time.
    expect(source).toContain('Add :WKAppBoundDomains array');
    expect(source).toContain('new URL(c.server.url).hostname');
    expect(source).not.toMatch(/WKAppBoundDomains:0 string portal\./);
  });

  test('bootstrap-ios raises the iOS floor to 15.0 and attaches the privacy manifest to the App target', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    expect(source).toContain('IOS_MIN="15.0"');
    expect(source).toMatch(/platform :ios, '\$\{IOS_MIN\}'/);
    expect(source).toContain('IPHONEOS_DEPLOYMENT_TARGET = ${IOS_MIN};');
    expect(source).toContain('phase.add_file_reference(ref, true) unless phase.files_references.include?(ref)');
    // Pods targets take their floor from podspecs: post_install raises them too.
    expect(source).toContain('waves: iOS floor');
    expect(source).toContain('installer.pods_project.targets.each');
    // A Podfile floor above 15 is kept, and a Podfile with no post_install gets one.
    expect(source).toContain("s/^platform :ios, '([0-9]|1[0-4])");
    expect(source).toContain('post_install do |installer|\\n" + hook + "end');
    // A missing Homebrew wrapper must not end the script under pipefail.
    expect(source).toMatch(/POD_GEM_HOME="\$\(.*\|\| true\)"/);
    // No GNU-only readlink -f as the first choice; CocoaPods' own Ruby runs the steps.
    expect(source).toContain('realpath "$POD_BIN"');
    expect(source).toContain('GEM_HOME="$POD_GEM_HOME" "$POD_RUBY" "$@"');
    // A gem-installed CocoaPods (no Homebrew GEM_HOME) still runs the xcodeproj steps.
    expect(source).not.toContain('if [ -n "$POD_GEM_HOME" ] && (cd ios/App');
    // The manual add step prints only when the automatic attach failed.
    expect(source).toContain('if [ "${PRIVACY_ATTACHED:-0}" != "1" ]; then');
    // The floor is raised before `npx cap sync ios`, which runs pod install.
    expect(source.indexOf('IOS_MIN="15.0"')).toBeLessThan(source.indexOf('\nnpx cap sync ios'));
  });

  test('bootstrap-ios adopts the UIScene life cycle that iOS 27 SDK builds require', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    expect(source).toContain('class SceneDelegate: UIResponder, UIWindowSceneDelegate');
    expect(source).toContain('ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url');
    expect(source).toContain('$(PRODUCT_MODULE_NAME).SceneDelegate');
    expect(source).toContain('UISceneStoryboardFile string Main');
    // A push tapped while the app was closed reaches Capacitor's push handler.
    expect(source).toContain('connectionOptions.notificationResponse');
    expect(source).toContain('router.userNotificationCenter(center, didReceive: response');
    // The tap is kept until the handler exists: no attempt limit.
    expect(source).toContain('private var pendingNotificationResponse: UNNotificationResponse?');
    expect(source).not.toContain('attemptsLeft');
    // CocoaPods' embed-frameworks script cannot run inside Xcode's user-script sandbox.
    expect(source).toContain('s/ENABLE_USER_SCRIPT_SANDBOXING = YES;/ENABLE_USER_SCRIPT_SANDBOXING = NO;/g');
    // The manifest is written only after the delegate is in the target.
    expect(source.indexOf('target.source_build_phase')).toBeLessThan(source.indexOf('Add $SCENE_KEY dict'));
  });

  test('bootstrap-ios answers the export compliance question in Info.plist', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    // A boolean, not a string: App Store Connect ignores a string value and holds the build.
    expect(source).toContain('Add :ITSAppUsesNonExemptEncryption bool false');
    expect(source).not.toMatch(/set_plist ITSAppUsesNonExemptEncryption/);
  });

  test('Xcode Cloud can generate the ignored iOS project from a clean clone', () => {
    const postClone = path.join(root, 'client/ios/App/ci_scripts/ci_post_clone.sh');
    // Xcode Cloud runs ci_scripts/ci_post_clone.sh from beside the workspace, and only if it is executable.
    expect(fs.statSync(postClone).mode & 0o111).not.toBe(0);
    const ci = fs.readFileSync(postClone, 'utf8');
    expect(ci).toContain('bash scripts/mobile/bootstrap-ios.sh');
    expect(ci).toMatch(/^export CI=true$/m);
    // Node follows .nvmrc and is checked against the published checksums.
    expect(ci).toContain('< .nvmrc');
    expect(ci).toContain('shasum -a 256 -c -');
    // That folder is the only tracked path inside the generated project.
    const tracked = spawnSync('git', ['ls-files', 'client/ios'], { cwd: root, encoding: 'utf8' });
    expect(tracked.stdout.trim().split('\n')).toEqual(['client/ios/App/ci_scripts/ci_post_clone.sh']);
    const ignored = spawnSync('git', ['check-ignore', '-q', 'client/ios/App/App.xcodeproj/project.pbxproj'], { cwd: root });
    expect(ignored.status).toBe(0);

    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    // A clean clone has client/ios/App (the tracked folder) but no project: the add still runs.
    expect(source).toContain('if [ ! -d "ios/App/App.xcodeproj" ]; then');
    expect(source).not.toContain('if [ ! -d "ios/App" ]; then');
    // The tracked folder is moved aside for `cap add` and put back on every exit.
    expect(source).toContain('trap restore_ci_scripts EXIT');
    expect(source.indexOf('hold_ci_scripts\n  # Only empty folders')).toBeLessThan(source.indexOf('npx cap add ios'));
    // Xcode Cloud builds only a shared scheme; version and team are written only when named.
    expect(source).toContain('scheme.save_as(project.path, "App", true)');
    expect(source).toContain('c.build_settings["MARKETING_VERSION"] = version unless version.empty?');
    expect(source).toContain('c.build_settings["DEVELOPMENT_TEAM"] = team unless team.empty?');
  });

  test('the Lock Screen visit card is wired in only on request, and its Swift matches what the server sends', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-ios.sh'), 'utf8');
    // A release build takes the card on deliberately: no variable, no card.
    expect(source).toContain('if [ "${WAVES_IOS_VISIT_CARD:-0}" = "1" ]; then');
    // A project that already has the card is never reused for a build without it (cap sync would drop the
    // plugin's registration and leave the extension embedded): the script stops before it installs anything.
    const reuseGuard = source.indexOf('if [ "${WAVES_IOS_VISIT_CARD:-0}" != "1" ] && grep -qs \'WavesVisitCard\' ios/App/App.xcodeproj/project.pbxproj; then');
    expect(reuseGuard).toBeGreaterThan(-1);
    expect(reuseGuard).toBeLessThan(source.indexOf('\nnpm ci\n'));
    expect(source).toContain('git clean -fdX client/ios');
    // It runs after the sync that rewrites capacitor.config.json, and after the version, team and push setup.
    const cardStep = source.indexOf('scripts/mobile/ios_visit_card.rb');
    expect(cardStep).toBeGreaterThan(source.indexOf('\nnpx cap sync ios'));
    expect(cardStep).toBeGreaterThan(source.indexOf('c.build_settings["MARKETING_VERSION"]'));
    expect(cardStep).toBeGreaterThan(source.indexOf('ios_push.py" configure'));

    const wiring = fs.readFileSync(path.join(root, 'scripts/mobile/ios_visit_card.rb'), 'utf8');
    const card = (name) => fs.readFileSync(path.join(root, 'client/resources/visit-card', name), 'utf8');
    // Apple matches the attributes type by NAME against the server's push, and decodes these keys.
    const { ATTRIBUTES_TYPE } = require('../services/apns-live-activity');
    expect(card('WavesVisitAttributes.swift')).toContain(`struct ${ATTRIBUTES_TYPE}: ActivityAttributes`);
    for (const field of ['phase: String', 'title: String', 'detail: String', 'step: Int', 'visitRef: String']) {
      expect(card('WavesVisitAttributes.swift')).toContain(`var ${field}`);
    }
    // The class name is how Capacitor finds the plugin; the JS name is what the web app asks for.
    expect(card('WavesVisitCardPlugin.swift')).toContain('@objc(WavesVisitCardPlugin)');
    expect(card('WavesVisitCardPlugin.swift')).toContain('public let jsName = "WavesVisitCard"');
    expect(wiring).toContain('PLUGIN_CLASS = "WavesVisitCardPlugin"');
    expect(wiring).toContain('classes << PLUGIN_CLASS');
    // A card that listens on an Apple channel needs iOS 18, and iOS starts none without the plist key.
    expect(wiring).toContain('EXTENSION_FLOOR = "18.0"');
    expect(wiring).toContain('info["NSSupportsLiveActivities"] = true');
    // App Store Connect refuses an extension whose version, build number or team differs from its app's.
    expect(wiring).toContain('MIRRORED_SETTINGS = %w[MARKETING_VERSION CURRENT_PROJECT_VERSION DEVELOPMENT_TEAM');
    expect(card('Info.plist')).toContain('$(MARKETING_VERSION)');
    expect(card('Info.plist')).toContain('$(CURRENT_PROJECT_VERSION)');
    expect(card('Info.plist')).toContain('com.apple.widgetkit-extension');
    // GitHub CI compiles the card on every mobile change.
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/tests.yml'), 'utf8');
    expect(workflow).toMatch(/WAVES_IOS_VISIT_CARD: "1"\n\s+run: bash scripts\/mobile\/bootstrap-ios\.sh/);
  });

  test('bootstrap-ios installs the tracked icon into a clean catalog repeatably', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-ios-assets-'));
    const assetCatalog = path.join(fixture, 'Assets.xcassets');
    const iconSet = path.join(assetCatalog, 'AppIcon.appiconset');
    const splashSet = path.join(assetCatalog, 'Splash.imageset');
    const iconSource = path.join(root, 'client/resources/icon.png');
    const iconDest = path.join(iconSet, 'AppIcon-512@2x.png');
    const splashDest = path.join(splashSet, 'splash-2732x2732.png');
    const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const expectedCatalog = {
      images: [{ filename: 'AppIcon-512@2x.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
      info: { author: 'xcode', version: 1 },
    };
    try {
      fs.mkdirSync(iconSet, { recursive: true });
      fs.mkdirSync(splashSet, { recursive: true });
      fs.writeFileSync(splashDest, 'capacitor splash');
      const run = () => spawnSync('bash', [path.join(root, 'scripts/mobile/bootstrap-ios.sh'), '--assets-only'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, WAVES_IOS_ASSET_ROOT: assetCatalog },
      });

      const sourcePng = fs.readFileSync(iconSource);
      expect([sourcePng.readUInt32BE(16), sourcePng.readUInt32BE(20)]).toEqual([1024, 1024]);
      const sourceHash = hash(iconSource);
      let result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Waves app icon installed into AppIcon.appiconset');
      expect(hash(iconDest)).toBe(sourceHash);
      expect(JSON.parse(fs.readFileSync(path.join(iconSet, 'Contents.json'), 'utf8'))).toEqual(expectedCatalog);

      fs.writeFileSync(iconDest, 'stale icon');
      fs.writeFileSync(path.join(iconSet, 'Contents.json'), '{}');
      result = run();
      expect(result.status).toBe(0);
      expect(hash(iconDest)).toBe(sourceHash);
      expect(JSON.parse(fs.readFileSync(path.join(iconSet, 'Contents.json'), 'utf8'))).toEqual(expectedCatalog);
      expect(fs.readFileSync(splashDest)).toEqual(fs.readFileSync(path.join(root, 'client/resources/splash-2732x2732.png')));

      fs.rmSync(iconSet, { recursive: true });
      result = run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('icon source or app-icon set missing');
      expect(hash(iconSource)).toBe(sourceHash);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  // Regression: the allowlist stayed frozen at its 2026-07-08 list while
  // /appointment, /secure, /visit, /reservice, /inspection and /price-change
  // shipped, so those links opened Chrome instead of the Android app.
  test('Android App Links claim every customer page, from the same list emailed links use', () => {
    const { APP_LINK_PATH_PREFIXES, BROWSER_ONLY_PATH_ROOTS } = require('../services/messaging/email-link-policy');
    const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-android.sh'), 'utf8');
    const android = source.match(/APP_LINK_PREFIXES="([^"]+)"/)[1].split(/\s+/);
    expect([...android].sort()).toEqual([...APP_LINK_PATH_PREFIXES].sort());
    // Texted links have no scheme and open as http://; an https-only filter sent them all to Chrome.
    expect(source).toContain('<data android:scheme=\\"http\\" />');
    expect(source).toContain('<data android:scheme=\\"https\\" android:host=\\"portal.wavespestcontrol.com\\" />');

    // Customer-reachable pages that open in the browser on purpose (the iOS
    // association file excludes the same roots).
    const app = fs.readFileSync(path.join(root, 'client/src/App.jsx'), 'utf8');
    const routeRoots = new Set([...app.matchAll(/<Route path="(\/[a-z-]+)[^"]*"/g)].map((m) => m[1]));
    routeRoots.delete('/admin');
    routeRoots.delete('/tech');
    expect(routeRoots.size).toBeGreaterThan(20);
    const unclaimed = [...routeRoots].filter((route) => !BROWSER_ONLY_PATH_ROOTS.includes(route)
      && !APP_LINK_PATH_PREFIXES.some((prefix) => `${route}/`.startsWith(prefix)));
    expect(unclaimed).toEqual([]);
  });

  test('the phone apps answer an alert at the address the server listens on, in the field it reads', () => {
    const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
    const swift = read('client/resources/alert-receipt/NotificationService.swift');
    const java = read('client/resources/android-alert-receipt/AlertReceiptMessagingService.java');
    for (const source of [swift, java]) {
      expect(source).toContain('https://portal.wavespestcontrol.com/api/alert-arrivals');
      expect(source).toContain('"arrivalToken"');
      expect(source).toContain('"token"');
    }
    expect(read('server/index.js')).toContain("app.use('/api/alert-arrivals'");
    // iOS finds the class by this name, and a release build takes the extension on deliberately.
    expect(read('client/resources/alert-receipt/Info.plist')).toContain('$(PRODUCT_MODULE_NAME).NotificationService');
    expect(read('scripts/mobile/bootstrap-ios.sh')).toContain('if [ "${WAVES_IOS_ALERT_RECEIPT:-0}" = "1" ]; then');
    expect(read('.github/workflows/tests.yml')).toContain('WAVES_IOS_ALERT_RECEIPT: "1"');
    // A release build must not lose the receipts or the Lock Screen card to a missing workflow setting.
    const cloudBuild = read('client/ios/App/ci_scripts/ci_post_clone.sh');
    expect(cloudBuild).toContain('export WAVES_IOS_ALERT_RECEIPT="${WAVES_IOS_ALERT_RECEIPT:-1}"');
    expect(cloudBuild).toContain('export WAVES_IOS_VISIT_CARD="${WAVES_IOS_VISIT_CARD:-1}"');
  });

  test('bootstrap-android swaps in the receipt service once, however often it runs', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-android-receipts-'));
    try {
      fs.mkdirSync(path.join(fixture, 'src/main'), { recursive: true });
      const manifest = path.join(fixture, 'src/main/AndroidManifest.xml');
      const gradle = path.join(fixture, 'build.gradle');
      fs.writeFileSync(manifest, '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n    <application>\n    </application>\n</manifest>\n');
      fs.writeFileSync(gradle, 'android {\n}\n\ndependencies {\n}\n');
      const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-android.sh'), 'utf8');
      const step = source.match(/^install_alert_receipts\(\) \{[\s\S]*?^\}/m)[0];
      for (let run = 0; run < 2; run += 1) {
        execFileSync('bash', ['-c', `set -euo pipefail\n${step}\ninstall_alert_receipts "$1"`, 'bash', fixture], { cwd: path.join(root, 'client') });
      }
      const xml = fs.readFileSync(manifest, 'utf8');
      expect(xml.match(/com\.google\.firebase\.MESSAGING_EVENT/g)).toHaveLength(1);
      expect(xml).toContain('android:name="com.capacitorjs.plugins.pushnotifications.MessagingService" tools:node="remove"');
      expect(xml.match(/xmlns:tools=/g)).toHaveLength(1);
      expect(fs.readFileSync(gradle, 'utf8').match(/firebase-messaging:[0-9.]+"/g)).toHaveLength(1);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('native shell uses slim native-shell webDir, wires server.errorPath, and configures Android edge-to-edge + StatusBar', () => {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'client/capacitor.config.json'), 'utf8'));
    expect(config.webDir).toBe('native-shell');
    expect(config.server.errorPath).toBe('index.html');
    const shellHtml = fs.readFileSync(path.join(root, 'client/native-shell/index.html'), 'utf8');
    expect(Buffer.byteLength(shellHtml, 'utf8')).toBeLessThan(20 * 1024);
    expect(shellHtml).toContain('document.referrer');
    expect(shellHtml).toContain('parsed.origin === PORTAL_ORIGIN');
    expect(shellHtml).toContain("window.addEventListener('online', retryNavigation)");
    expect(config.android).toMatchObject({
      backgroundColor: '#E5EFF7',
      adjustMarginsForEdgeToEdge: 'auto',
    });
    expect(config.plugins.StatusBar).toMatchObject({
      style: 'LIGHT',
      backgroundColor: '#E5EFF7',
    });
    for (const script of ['bootstrap-ios.sh', 'bootstrap-android.sh']) {
      const source = fs.readFileSync(path.join(root, 'scripts/mobile', script), 'utf8');
      expect(source).not.toMatch(/^npm run build$/m);
      expect(source).toContain('test -f native-shell/index.html');
    }
  });

  test('bootstrap-android installs Waves launcher/adaptive icons, monochrome notification icon, splash, and idempotent FCM manifest metadata', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-android-assets-'));
    const resRoot = path.join(fixture, 'res');
    const manifestPath = path.join(fixture, 'AndroidManifest.xml');
    try {
      fs.mkdirSync(path.join(resRoot, 'drawable-port-xxhdpi'), { recursive: true });
      fs.writeFileSync(
        manifestPath,
        '<?xml version="1.0" encoding="utf-8"?>\n<manifest>\n    <application>\n        <activity android:name=".MainActivity" />\n    </application>\n</manifest>\n',
      );
      const run = () => spawnSync('bash', [path.join(root, 'scripts/mobile/bootstrap-android.sh'), '--assets-only'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, WAVES_ANDROID_RES_ROOT: resRoot, WAVES_ANDROID_MANIFEST: manifestPath },
      });

      const first = run();
      expect(first.status).toBe(0);
      expect(first.stdout).toContain('Waves launcher & adaptive icons installed');
      // Running twice against the same AndroidManifest.xml must replace — never
      // duplicate — the three FCM <meta-data> entries (even though @drawable/...
      // and @color/... values contain forward slashes).
      const second = run();
      expect(second.status).toBe(0);
      const manifestAfterTwoRuns = fs.readFileSync(manifestPath, 'utf8');
      for (const name of [
        'com.google.firebase.messaging.default_notification_icon',
        'com.google.firebase.messaging.default_notification_color',
        'com.google.firebase.messaging.default_notification_channel_id',
      ]) {
        const matches = manifestAfterTwoRuns.match(new RegExp(name.replace(/\./g, '\\.'), 'g')) || [];
        expect(matches).toHaveLength(1);
      }
      expect(manifestAfterTwoRuns).toContain('android:allowBackup="false"');
      expect(manifestAfterTwoRuns).not.toContain('android:allowBackup="true"');
      expect(manifestAfterTwoRuns).toContain('android:resource="@drawable/ic_stat_waves"');
      expect(manifestAfterTwoRuns).toContain('android:resource="@color/waves_notification_color"');
      expect(manifestAfterTwoRuns).toContain('android:value="waves_service_updates"');

      // Also verify an existing android:allowBackup="true" is overwritten to false.
      fs.writeFileSync(
        manifestPath,
        '<?xml version="1.0" encoding="utf-8"?>\n<manifest>\n    <application android:allowBackup="true">\n        <activity android:name=".MainActivity" />\n    </application>\n</manifest>\n',
      );
      expect(run().status).toBe(0);
      const manifestAfterOverwrite = fs.readFileSync(manifestPath, 'utf8');
      expect(manifestAfterOverwrite).toContain('android:allowBackup="false"');
      expect(manifestAfterOverwrite).not.toContain('android:allowBackup="true"');

      for (const bucket of ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi']) {
        for (const file of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) {
          const p = path.join(resRoot, bucket, file);
          expect(fs.existsSync(p)).toBe(true);
          expect(fs.statSync(p).size).toBeGreaterThan(100);
        }
      }
      expect(fs.readFileSync(path.join(resRoot, 'mipmap-anydpi-v26/ic_launcher.xml'), 'utf8')).toContain('<adaptive-icon');
      expect(fs.readFileSync(path.join(resRoot, 'values/ic_launcher_background.xml'), 'utf8')).toContain('#1299DE');
      expect(fs.readFileSync(path.join(resRoot, 'drawable/ic_stat_waves.xml'), 'utf8')).toContain('<vector');
      expect(fs.readFileSync(path.join(resRoot, 'values/waves_colors.xml'), 'utf8')).toContain('#04395E');
      expect(fs.existsSync(path.join(resRoot, 'drawable/splash.png'))).toBe(true);
      expect(fs.existsSync(path.join(resRoot, 'drawable-port-xxhdpi/splash.png'))).toBe(true);

      const source = fs.readFileSync(path.join(root, 'scripts/mobile/bootstrap-android.sh'), 'utf8');
      expect(source).toContain('ANDROID_MIN_SDK=24');
      expect(source).toContain('minSdkVersion = $ANDROID_MIN_SDK');
      expect(source).toContain('WAVES_ANDROID_VERSION_NAME');
      expect(source).toContain('WAVES_ANDROID_VERSION_CODE');
      expect(source).toContain('pin_android_allow_backup_false');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('WavesPay iOS pins Keychain items to ThisDeviceOnly and sanitizes WKDownload filenames', () => {
    const keychain = fs.readFileSync(path.join(root, 'ios/WavesPay/Sources/Keychain.swift'), 'utf8');
    expect(keychain).toContain('kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly');
    expect(keychain).not.toMatch(/kSecAttrAccessibleAfterFirstUnlock(?!ThisDeviceOnly)/);

    const portalView = fs.readFileSync(path.join(root, 'ios/WavesPay/Sources/PortalView.swift'), 'utf8');
    expect(portalView).toContain('static func safeDownloadFilename(');
    expect(portalView).toContain('Portal.safeDownloadFilename(suggestedFilename)');
  });
});
