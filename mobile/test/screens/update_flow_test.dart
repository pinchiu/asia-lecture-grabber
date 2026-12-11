import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:asia_lecture_grabber/backend/grab_engine.dart';
import 'package:asia_lecture_grabber/backend/update_service.dart';
import 'package:asia_lecture_grabber/config/constants.dart';
import 'package:asia_lecture_grabber/config/i18n.dart';
import 'package:asia_lecture_grabber/main.dart';
import 'package:asia_lecture_grabber/screens/lectures_screen.dart';
import 'package:asia_lecture_grabber/screens/settings_screen.dart';

/// 測試用引擎：阻斷任何真實網路請求，僅保留記憶體狀態。
class _FakeGrabEngine extends GrabEngine {
  @override
  Future<void> refreshLectures() async {}

  @override
  Future<void> autoLoginIfRemembered() async {}
}

/// 記錄 Navigator 推入的 Route，用以驗證是否使用原生 CupertinoPageRoute。
class _RecordingNavigatorObserver extends NavigatorObserver {
  final List<Route<dynamic>> pushedRoutes = <Route<dynamic>>[];

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    pushedRoutes.add(route);
    super.didPush(route, previousRoute);
  }
}

/// 建立測試用版本發布資訊。
ReleaseInfo _buildRelease({
  String tagName = 'v9.9.9',
  String body = '修正若干問題\n提升下載穩定性',
}) {
  return ReleaseInfo(
    tagName: tagName,
    name: 'Release $tagName',
    body: body,
    apkUrl: 'https://example.com/app.apk',
    apkSize: 10 * 1024 * 1024,
    htmlUrl: 'https://example.com/release',
    hasUpdate: true,
    sha256Url: 'https://example.com/app.apk.sha256',
  );
}

/// 放大測試畫布，讓設定頁所有卡片都能完成佈局。
void _useLargeSurface(WidgetTester tester) {
  tester.view.physicalSize = const Size(1200, 3000);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// 取得包住更新提示列或操作按鈕的彈簧縮放元件。
Finder _scaleAround(Finder target) {
  return find.ancestor(of: target, matching: find.byType(AnimatedScale));
}

void main() {
  setUp(() {
    I18n.mode.value = 'zh';
    I18n.currentLang.value = 'zh';
  });

  testWidgets('綠色更新提示列按壓後以 CupertinoPageRoute 推入設定頁並顯示版本與更新內容', (tester) async {
    _useLargeSurface(tester);

    final release = _buildRelease();
    final notifier = ValueNotifier<ReleaseInfo?>(release);
    final engine = _FakeGrabEngine();
    final observer = _RecordingNavigatorObserver();

    await tester.pumpWidget(
      CupertinoApp(
        navigatorObservers: [observer],
        home: HomeScreen(
          engine: engine,
          initialUpdateNotifier: notifier,
          enableStartupUpdateCheck: false,
        ),
      ),
    );
    await tester.pump();

    // 啟動後靜默偵測到新版本時，僅顯示綠色提示列，不跳頁也不彈出對話框。
    expect(find.text('有可用的更新 v9.9.9'), findsOneWidget);
    expect(find.text('點擊前往更新'), findsOneWidget);
    expect(find.byType(CupertinoAlertDialog), findsNothing);

    final icon = tester.widget<Icon>(find.byKey(const ValueKey('update-banner-icon')));
    expect(icon.color, equals(AppColors.accentGreen));

    final banner = tester.widget<Container>(find.byKey(const ValueKey('update-banner')));
    final decoration = banner.decoration! as BoxDecoration;
    expect(
      decoration.border!.top.color,
      equals(AppColors.accentGreen.withValues(alpha: 0.65)),
    );

    // 按住提示列時彈簧縮放至 0.965，放開後回到 1.0 並推入設定頁。
    final bannerKey = find.byKey(const ValueKey('update-banner'));
    final gesture = await tester.startGesture(tester.getCenter(bannerKey));
    await tester.pump(const Duration(milliseconds: 180));
    expect(tester.widget<AnimatedScale>(_scaleAround(bannerKey)).scale, equals(0.965));

    await gesture.up();
    await tester.pump();

    // 放開後立即彈回 1.0，隨後才進行原生頁面推入轉場。
    expect(tester.widget<AnimatedScale>(_scaleAround(bannerKey)).scale, equals(1.0));

    await tester.pumpAndSettle();

    // 必須使用原生 CupertinoPageRoute 推入，才能保有 iOS 滑入與邊緣返回手勢。
    expect(observer.pushedRoutes.length, greaterThanOrEqualTo(2));
    expect(observer.pushedRoutes.last, isA<CupertinoPageRoute<dynamic>>());

    expect(find.byType(SettingsScreen), findsOneWidget);
    expect(find.text('目前版本 v${UpdateService.currentVersion}'), findsOneWidget);
    expect(find.text('最新版本 v9.9.9'), findsOneWidget);
    expect(find.text('更新內容'), findsOneWidget);
    expect(find.text('修正若干問題\n提升下載穩定性'), findsOneWidget);
    expect(find.text('下載並安裝'), findsOneWidget);

    // 推入頁可透過原生返回按鈕回到原分頁，設定分頁本身仍保留。
    await tester.tap(find.byIcon(CupertinoIcons.back));
    await tester.pumpAndSettle();
    expect(find.byType(SettingsScreen), findsNothing);
  });

  testWidgets('啟動時尚無可用更新不得讓 Stack 收縮為 0x0（v1.5.0 全黑畫面回歸測試）', (tester) async {
    // 不注入更新通知器（等於 initialUpdateNotifier: null），模擬 App 剛啟動、
    // 尚未查到新版本時的預設狀態。
    final engine = _FakeGrabEngine();

    await tester.pumpWidget(
      CupertinoApp(
        home: HomeScreen(
          engine: engine,
          enableStartupUpdateCheck: false,
        ),
      ),
    );
    await tester.pump();

    // 無更新時更新提示列回傳 SizedBox.shrink，過去會讓 Stack(loose) 收縮為
    // Size(0, 0)，導致 PageView 全黑並使底部導覽列出現負數 BoxConstraints。
    expect(tester.takeException(), isNull);
    expect(find.byKey(const ValueKey('update-banner')), findsNothing);

    final pageView = find.byType(PageView);
    expect(pageView, findsOneWidget);

    final pageViewSize = tester.getSize(pageView);
    expect(pageViewSize.width, greaterThan(300));
    expect(pageViewSize.height, greaterThan(500));

    // 第一個分頁必須實際完成佈局且具有非零尺寸，才代表畫面沒有全黑。
    final lecturesScreen = find.byType(LecturesScreen);
    expect(lecturesScreen, findsOneWidget);
    expect(lecturesScreen.hitTestable(), findsOneWidget);

    final lecturesSize = tester.getSize(lecturesScreen);
    expect(lecturesSize.width, greaterThan(0));
    expect(lecturesSize.height, greaterThan(0));

    // 底部毛玻璃導覽列的四個分頁標籤都必須正常渲染。
    final navBar = find.byWidgetPredicate(
      (widget) => widget.runtimeType.toString() == '_IosTransparentGlassNavBar',
    );
    expect(navBar, findsOneWidget);

    for (final label in <String>['講座情報', '搶課排程', '個人行程', '系統設定']) {
      expect(
        find.descendant(of: navBar, matching: find.text(label)),
        findsOneWidget,
        reason: '底部導覽列應顯示分頁標籤：$label',
      );
    }
  });

  testWidgets('下載安裝全程固定於更新卡片內，依實際位元組顯示百分比、處理權限重試並以綠色勾選完成', (tester) async {
    _useLargeSurface(tester);

    final notifier = ValueNotifier<ReleaseInfo?>(_buildRelease());
    final engine = _FakeGrabEngine();

    final downloadGate = Completer<void>();
    final verifyGate = Completer<void>();
    final installCalls = <String>[];

    await tester.pumpWidget(
      CupertinoApp(
        home: SettingsScreen(
          engine: engine,
          availableUpdate: notifier,
          downloadAndVerifyOverride: (info, onProgress) async {
            // 刻意把 progress 比例傳為 0.0，僅以實際位元組（4.2 MB / 10 MB）
            // 驗證介面百分比嚴格由 received/total 位元組推算，而非進度參數。
            onProgress('downloading', 0.0, 4200000, 10000000);
            await downloadGate.future;
            onProgress('verifying', 1.0, 10000000, 10000000);
            await verifyGate.future;
            return '/data/user/0/app/cache/app-update.apk';
          },
          installApkOverride: (filePath) async {
            installCalls.add(filePath);
            return installCalls.length == 1
                ? InstallApkResult.permissionRequired
                : InstallApkResult.launched;
          },
        ),
      ),
    );
    await tester.pump();

    final downloadButton = find.byKey(const ValueKey('btn-download-install'));
    expect(downloadButton, findsOneWidget);
    expect(tester.getSize(downloadButton).height, equals(44));

    await tester.ensureVisible(downloadButton);
    await tester.pump();

    // 按下時與提示列相同的彈簧縮放回饋。
    final gesture = await tester.startGesture(tester.getCenter(downloadButton));
    await tester.pump(const Duration(milliseconds: 180));
    expect(tester.widget<AnimatedScale>(_scaleAround(downloadButton)).scale, equals(0.965));

    await gesture.up();
    await tester.pump();

    // 階段一：下載中，完全留在同一張卡片內，沒有下載 Modal 或第二個畫面。
    expect(find.byType(CupertinoAlertDialog), findsNothing);
    expect(find.byType(SettingsScreen), findsOneWidget);
    expect(find.byKey(const ValueKey('update-card')), findsOneWidget);
    expect(find.byKey(const ValueKey('update-download-progress')), findsOneWidget);
    expect(find.text('正在下載更新... 42%'), findsOneWidget);
    expect(find.byKey(const ValueKey('update-action-spinner')), findsOneWidget);
    // 載入指示器僅存在於卡片內按鈕中，沒有全螢幕載入畫面。
    expect(find.byType(CupertinoActivityIndicator), findsOneWidget);
    expect(tester.getSize(downloadButton).height, equals(44));

    final progressBar = tester.widget<FractionallySizedBox>(
      find.descendant(
        of: find.byKey(const ValueKey('update-download-progress')),
        matching: find.byType(FractionallySizedBox),
      ),
    );
    expect(progressBar.widthFactor, closeTo(0.42, 0.0001));

    // 階段二：SHA-256 驗證時進度條消失，但狀態區仍固定於同一張卡片。
    downloadGate.complete();
    await tester.pump();
    await tester.pump();
    expect(find.text('正在驗證 SHA-256 校驗碼...'), findsOneWidget);
    expect(find.byKey(const ValueKey('update-download-progress')), findsNothing);
    expect(find.byKey(const ValueKey('update-status-area')), findsOneWidget);
    expect(find.byType(CupertinoAlertDialog), findsNothing);

    // 階段三：開啟安裝程式，首次回報缺少權限時顯示 Cupertino 重試對話框。
    verifyGate.complete();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.text('正在開啟安裝程式...'), findsOneWidget);
    expect(find.text('需要安裝權限'), findsOneWidget);
    expect(find.byKey(const ValueKey('btn-retry-install')), findsOneWidget);
    expect(find.text('允許安裝 / 重試'), findsOneWidget);
    expect(installCalls.length, equals(1));

    // 階段四：點擊重試後自動再次呼叫 installApk，成功後於同一張卡片顯示綠色勾選。
    await tester.tap(find.byKey(const ValueKey('btn-retry-install')));
    await tester.pump();
    await tester.pumpAndSettle();

    expect(installCalls.length, equals(2));
    expect(installCalls.last, equals('/data/user/0/app/cache/app-update.apk'));
    expect(find.byType(CupertinoAlertDialog), findsNothing);
    expect(find.text('正在開啟安裝程式...'), findsNothing);
    expect(find.byKey(const ValueKey('update-installer-opened')), findsOneWidget);
    expect(find.text('安裝程式已開啟，請依系統畫面指示完成更新。'), findsOneWidget);
    expect(tester.getSize(downloadButton).height, equals(44));

    final checkIcon = tester.widget<Icon>(
      find.byKey(const ValueKey('update-installer-opened-icon')),
    );
    expect(checkIcon.icon, equals(CupertinoIcons.check_mark_circled_solid));
    expect(checkIcon.color, equals(AppColors.accentGreen));
  });
}
