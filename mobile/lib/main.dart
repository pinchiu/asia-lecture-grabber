import 'dart:ui';
import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'backend/grab_engine.dart';
import 'backend/update_service.dart';
import 'config/constants.dart';
import 'config/i18n.dart';
import 'screens/lectures_screen.dart';
import 'screens/targets_screen.dart';
import 'screens/calendar_screen.dart';
import 'screens/settings_screen.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Android 沉浸式透明狀態列與虛擬導覽列適配
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      statusBarColor: CupertinoColors.transparent,
      statusBarIconBrightness: Brightness.light,
      systemNavigationBarColor: AppColors.background,
      systemNavigationBarIconBrightness: Brightness.light,
    ),
  );

  // 初始化多語言系統
  await I18n.init();

  // 初始化純 Dart 搶課引擎
  final engine = GrabEngine();
  await engine.initFromStorage();

  // 背景嘗試自動登入並載入清冊（不阻塞主畫面渲染）
  engine.autoLoginIfRemembered();

  runApp(AsiaLectureGrabberApp(engine: engine));
}

class AsiaLectureGrabberApp extends StatelessWidget {
  final GrabEngine engine;

  const AsiaLectureGrabberApp({super.key, required this.engine});

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<String>(
      valueListenable: I18n.currentLang,
      builder: (context, currentLang, _) {
        return CupertinoApp(
          title: I18n.t('app_title'),
          debugShowCheckedModeBanner: false,
          theme: const CupertinoThemeData(
            brightness: Brightness.dark,
            scaffoldBackgroundColor: AppColors.background,
            barBackgroundColor: AppColors.glassBar,
            primaryColor: CupertinoColors.white,
            primaryContrastingColor: CupertinoColors.black,
            textTheme: CupertinoTextThemeData(
              primaryColor: CupertinoColors.white,
              textStyle: TextStyle(
                color: AppColors.textPrimary,
                fontFamily: '.SF Pro Text',
              ),
            ),
          ),
          home: HomeScreen(engine: engine),
        );
      },
    );
  }
}

class HomeScreen extends StatefulWidget {
  final GrabEngine engine;

  /// 由外部注入之可更新版本通知器，供測試或上層共用同一份狀態。
  final ValueNotifier<ReleaseInfo?>? initialUpdateNotifier;

  /// 是否於啟動後靜默檢查線上更新（測試時可關閉以避免真實網路請求）。
  final bool enableStartupUpdateCheck;

  const HomeScreen({
    super.key,
    required this.engine,
    this.initialUpdateNotifier,
    this.enableStartupUpdateCheck = true,
  });

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  late final PageController _pageController;
  int _currentIndex = 0;

  /// 目前可用的更新版本；`null` 代表尚未發現新版本。
  late final ValueNotifier<ReleaseInfo?> _availableUpdate;

  /// 是否由本 State 建立通知器（外部注入時由呼叫端負責釋放）。
  bool _ownsUpdateNotifier = false;

  @override
  void initState() {
    super.initState();
    _pageController = PageController(initialPage: _currentIndex);

    final injected = widget.initialUpdateNotifier;
    if (injected != null) {
      _availableUpdate = injected;
    } else {
      _availableUpdate = ValueNotifier<ReleaseInfo?>(null);
      _ownsUpdateNotifier = true;
    }

    // 啟動後於背景靜默檢查，僅更新通知器，不彈出任何干擾式對話框。
    if (widget.enableStartupUpdateCheck) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _checkUpdateSilently();
      });
    }
  }

  @override
  void dispose() {
    if (_ownsUpdateNotifier) {
      _availableUpdate.dispose();
    }
    _pageController.dispose();
    super.dispose();
  }

  /// 靜默查詢 GitHub 最新版本；失敗時完全忽略，不影響主畫面。
  Future<void> _checkUpdateSilently() async {
    try {
      final info = await UpdateService.checkUpdate();
      if (!mounted || info == null || !info.hasUpdate) return;
      _availableUpdate.value = info;
    } catch (_) {
      // 啟動檢查為非必要功能，任何錯誤皆靜默略過。
    }
  }

  void _onTabTapped(int index) {
    if (_currentIndex == index) return;
    HapticFeedback.selectionClick();
    setState(() {
      _currentIndex = index;
    });
    _pageController.animateToPage(
      index,
      duration: const Duration(milliseconds: 320),
      curve: Curves.easeInOutCubic,
    );
  }

  void _onPageChanged(int index) {
    if (_currentIndex == index) return;
    HapticFeedback.selectionClick();
    setState(() {
      _currentIndex = index;
    });
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.engine,
      builder: (context, _) {
        final targetCount = widget.engine.activeTargets().length;

        return CupertinoPageScaffold(
          backgroundColor: AppColors.background,
          child: Stack(
            // 必須為 expand：若 Stack 內出現 0x0 的非定位子元件（例如更新提示列在
            // 尚無可用版本時回傳的 SizedBox.shrink），Stack 會以 loose 模式收縮為
            // Size(0, 0)，連帶讓 Positioned.fill 的 PageView 與底部導覽列寬度歸零，
            // 造成整個主畫面全黑且導覽列出現負數 BoxConstraints。
            fit: StackFit.expand,
            children: [
              // 全螢幕透底 PageView（內容可滑入底部毛玻璃下方）
              Positioned.fill(
                child: PageView(
                  controller: _pageController,
                  physics: const BouncingScrollPhysics(),
                  onPageChanged: _onPageChanged,
                  children: [
                    _KeepAlivePage(child: LecturesScreen(engine: widget.engine)),
                    _KeepAlivePage(child: TargetsScreen(engine: widget.engine)),
                    _KeepAlivePage(child: CalendarScreen(engine: widget.engine)),
                    _KeepAlivePage(
                      child: SettingsScreen(
                        engine: widget.engine,
                        availableUpdate: _availableUpdate,
                      ),
                    ),
                  ],
                ),
              ),

              // 底部新版本在線更新提示列 (Bottom in-app update banner)
              // Positioned 必須永遠是 Stack 的直接子元件；ValueListenableBuilder 僅負責
              // 決定內容是否顯示，避免在無更新時由 0x0 的非定位子元件主導 Stack 尺寸。
              Positioned(
                left: 16,
                right: 16,
                bottom: 66,
                child: ValueListenableBuilder<ReleaseInfo?>(
                  valueListenable: _availableUpdate,
                  builder: (context, info, _) {
                    if (info == null || !info.hasUpdate) {
                      return const SizedBox.shrink();
                    }
                    return _UpdateBanner(
                      info: info,
                      engine: widget.engine,
                      availableUpdate: _availableUpdate,
                    );
                  },
                ),
              ),

              // 底部懸浮貼底之 iOS 原生液態磨砂毛玻璃導覽列（支援左右滑動與直接手指拖拉滑塊特效）
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                child: _IosTransparentGlassNavBar(
                  pageController: _pageController,
                  currentIndex: _currentIndex,
                  targetCount: targetCount,
                  onTabSelected: _onTabTapped,
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

class _UpdateBanner extends StatefulWidget {
  final ReleaseInfo info;
  final GrabEngine engine;
  final ValueNotifier<ReleaseInfo?> availableUpdate;

  const _UpdateBanner({
    required this.info,
    required this.engine,
    required this.availableUpdate,
  });

  @override
  State<_UpdateBanner> createState() => _UpdateBannerState();
}

class _UpdateBannerState extends State<_UpdateBanner> {
  /// 是否正被手指按住；按住時縮放至 0.965 形成彈簧回饋。
  bool _pressed = false;

  /// 以原生 CupertinoPageRoute 推入設定頁，保留 iOS 滑入與邊緣手勢返回。
  void _openSettings() {
    Navigator.of(context).push(
      CupertinoPageRoute(
        builder: (_) => SettingsScreen(
          engine: widget.engine,
          availableUpdate: widget.availableUpdate,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedScale(
      scale: _pressed ? 0.965 : 1.0,
      duration: const Duration(milliseconds: 160),
      curve: Curves.easeOutBack,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: (_) {
          setState(() => _pressed = true);
          HapticFeedback.lightImpact();
        },
        onTapUp: (_) => setState(() => _pressed = false),
        onTapCancel: () => setState(() => _pressed = false),
        onTap: _openSettings,
        child: Container(
          key: const ValueKey('update-banner'),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(
            color: const Color(0xE61D2027),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: AppColors.accentGreen.withValues(alpha: 0.65), width: 0.9),
            boxShadow: const [
              BoxShadow(
                color: Color(0x33000000),
                blurRadius: 12,
                offset: Offset(0, 4),
              ),
            ],
          ),
          child: Row(
            children: [
              Container(
                padding: const EdgeInsets.all(5),
                decoration: BoxDecoration(
                  color: AppColors.accentGreen.withValues(alpha: 0.16),
                  shape: BoxShape.circle,
                ),
                child: const Icon(
                  CupertinoIcons.arrow_down_circle_fill,
                  key: ValueKey('update-banner-icon'),
                  size: 18,
                  color: AppColors.accentGreen,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      I18n.t('update_banner_available', params: {'version': widget.info.tagName}),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: AppColors.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      I18n.t('update_banner_tap'),
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w500,
                        color: AppColors.accentGreen.withValues(alpha: 0.9),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 6),
              const Icon(
                CupertinoIcons.chevron_right,
                size: 16,
                color: AppColors.accentGreen,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _IosTransparentGlassNavBar extends StatefulWidget {
  final PageController pageController;
  final int currentIndex;
  final int targetCount;
  final ValueChanged<int> onTabSelected;

  const _IosTransparentGlassNavBar({
    required this.pageController,
    required this.currentIndex,
    required this.targetCount,
    required this.onTabSelected,
  });

  @override
  State<_IosTransparentGlassNavBar> createState() => _IosTransparentGlassNavBarState();
}

class _IosTransparentGlassNavBarState extends State<_IosTransparentGlassNavBar> {
  bool _isDragging = false;
  double _dragPage = 0.0;

  List<_TabItemData> _getTabs() => [
    _TabItemData(icon: CupertinoIcons.book, activeIcon: CupertinoIcons.book_fill, label: I18n.t('tab_lectures')),
    _TabItemData(icon: CupertinoIcons.alarm, activeIcon: CupertinoIcons.alarm_fill, label: I18n.t('tab_targets')),
    _TabItemData(icon: CupertinoIcons.calendar, activeIcon: CupertinoIcons.calendar_today, label: I18n.t('tab_calendar')),
    _TabItemData(icon: CupertinoIcons.gear_alt, activeIcon: CupertinoIcons.gear_alt_fill, label: I18n.t('tab_settings')),
  ];

  @override
  Widget build(BuildContext context) {
    final tabs = _getTabs();

    return ClipRect(
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 25, sigmaY: 25),
        child: Container(
          decoration: const BoxDecoration(
            color: Color(0x66121212), // 40% 深色液態磨砂毛玻璃
            border: Border(top: BorderSide(color: Color(0x2BFFFFFF), width: 0.5)), // 頂部高光極細邊
          ),
          child: SafeArea(
            top: false,
            child: LayoutBuilder(
              builder: (context, constraints) {
                final totalWidth = constraints.maxWidth;
                final tabWidth = totalWidth / tabs.length;
                // 寬度必須夾在非負值：極窄畫布或尚未完成佈局時 tabWidth 可能小於 10，
                // 未夾住會產生負的 gliderWidth 並在 Positioned 內丟出 BoxConstraints 例外。
                final gliderWidth = (tabWidth - 10).clamp(0.0, double.infinity);

                return GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onHorizontalDragStart: (details) {
                    _isDragging = true;
                    HapticFeedback.selectionClick();
                    _updateDrag(details.localPosition.dx, totalWidth, tabWidth, tabs.length);
                  },
                  onHorizontalDragUpdate: (details) {
                    _updateDrag(details.localPosition.dx, totalWidth, tabWidth, tabs.length);
                  },
                  onHorizontalDragEnd: (details) {
                    _isDragging = false;
                    final targetIndex = _dragPage.round().clamp(0, tabs.length - 1);
                    HapticFeedback.lightImpact();
                    widget.onTabSelected(targetIndex);
                  },
                  onHorizontalDragCancel: () {
                    _isDragging = false;
                  },
                  child: SizedBox(
                    height: 56,
                    child: AnimatedBuilder(
                      animation: widget.pageController,
                      builder: (context, _) {
                        double currentPage = widget.currentIndex.toDouble();
                        if (_isDragging) {
                          currentPage = _dragPage;
                        } else if (widget.pageController.hasClients && widget.pageController.page != null) {
                          currentPage = widget.pageController.page!;
                        }

                        // 左緣上限同樣先夾住非負下限，避免 totalWidth 極小時
                        // clamp 上下界顛倒（5.0 > 上限）而拋出例外。
                        final maxLeft = (totalWidth - gliderWidth - 5).clamp(5.0, double.infinity);
                        final gliderLeft = (currentPage * tabWidth + 5).clamp(5.0, maxLeft);

                        return Stack(
                          alignment: Alignment.centerLeft,
                          children: [
                            // iOS 磨砂液態毛玻璃滑塊（帶物理拖拉拉伸反饋）
                            Positioned(
                              left: gliderLeft,
                              top: 6,
                              child: Container(
                                width: gliderWidth,
                                height: 44,
                                decoration: BoxDecoration(
                                  color: const Color(0x26FFFFFF), // 純白 15% 半透明磨砂玻璃
                                  borderRadius: BorderRadius.circular(14),
                                  border: Border.all(color: const Color(0x38FFFFFF), width: 0.6),
                                  boxShadow: const [
                                    BoxShadow(
                                      color: Color(0x1A000000),
                                      blurRadius: 8,
                                      offset: Offset(0, 2),
                                    ),
                                  ],
                                ),
                              ),
                            ),

                            // Tab 按鈕列表
                            Row(
                              children: List.generate(tabs.length, (idx) {
                                final tab = tabs[idx];
                                final isSelected = widget.currentIndex == idx;
                                final isTarget = idx == 1 && widget.targetCount > 0;

                                return Expanded(
                                  child: GestureDetector(
                                    behavior: HitTestBehavior.opaque,
                                    onTap: () {
                                      HapticFeedback.selectionClick();
                                      widget.onTabSelected(idx);
                                    },
                                    child: Container(
                                      color: CupertinoColors.transparent,
                                      child: Column(
                                        mainAxisAlignment: MainAxisAlignment.center,
                                        children: [
                                          Stack(
                                            clipBehavior: Clip.none,
                                            children: [
                                              Icon(
                                                isSelected ? tab.activeIcon : tab.icon,
                                                size: 21,
                                                color: isSelected ? CupertinoColors.white : const Color(0x8AFFFFFF),
                                              ),
                                              if (isTarget)
                                                Positioned(
                                                  right: -7,
                                                  top: -3,
                                                  child: Container(
                                                    padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                                                    decoration: BoxDecoration(
                                                      color: AppColors.accentBlue,
                                                      borderRadius: BorderRadius.circular(8),
                                                    ),
                                                    constraints: const BoxConstraints(minWidth: 14, minHeight: 14),
                                                    child: Text(
                                                      '${widget.targetCount}',
                                                      textAlign: TextAlign.center,
                                                      style: const TextStyle(
                                                        color: CupertinoColors.white,
                                                        fontSize: 9,
                                                        fontWeight: FontWeight.bold,
                                                      ),
                                                    ),
                                                  ),
                                                ),
                                            ],
                                          ),
                                          const SizedBox(height: 2),
                                          Text(
                                            tab.label,
                                            style: TextStyle(
                                              fontSize: 10,
                                              fontWeight: isSelected ? FontWeight.w600 : FontWeight.normal,
                                              color: isSelected ? CupertinoColors.white : const Color(0x8AFFFFFF),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ),
                                );
                              }),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                );
              },
            ),
          ),
        ),
      ),
    );
  }

  void _updateDrag(double dx, double totalWidth, double tabWidth, int tabCount) {
    final raw = (dx / tabWidth) - 0.5;
    final clamped = raw.clamp(0.0, (tabCount - 1).toDouble());

    if ((clamped - _dragPage).abs() > 0.01) {
      final oldInt = _dragPage.round();
      final newInt = clamped.round();
      if (oldInt != newInt) HapticFeedback.selectionClick();

      setState(() {
        _dragPage = clamped;
      });

      if (widget.pageController.hasClients) {
        widget.pageController.position.jumpTo(clamped * totalWidth);
      }
    }
  }
}

class _TabItemData {
  final IconData icon;
  final IconData activeIcon;
  final String label;

  const _TabItemData({
    required this.icon,
    required this.activeIcon,
    required this.label,
  });
}

class _KeepAlivePage extends StatefulWidget {
  final Widget child;

  const _KeepAlivePage({required this.child});

  @override
  State<_KeepAlivePage> createState() => _KeepAlivePageState();
}

class _KeepAlivePageState extends State<_KeepAlivePage> with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => true;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return widget.child;
  }
}
