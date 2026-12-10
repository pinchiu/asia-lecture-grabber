import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import '../backend/grab_engine.dart';
import '../backend/update_service.dart';
import '../config/constants.dart';
import '../config/i18n.dart';

/// App 內更新流程目前所處階段。
enum _UpdatePhase { idle, downloading, verifying, launching, opened }

class SettingsScreen extends StatefulWidget {
  final GrabEngine engine;

  /// 由主畫面共用之可用更新通知器；變更時同步更新本頁版本資訊。
  final ValueNotifier<ReleaseInfo?>? availableUpdate;

  /// 測試用之下載與校驗覆寫；未提供時走 [UpdateService.downloadAndVerifyApk]。
  final Future<String> Function(
    ReleaseInfo info,
    void Function(String phase, double progress, int received, int total) onProgress,
  )? downloadAndVerifyOverride;

  /// 測試用之安裝覆寫；未提供時走 [UpdateService.installApk]。
  final Future<InstallApkResult> Function(String filePath)? installApkOverride;

  const SettingsScreen({
    super.key,
    required this.engine,
    this.availableUpdate,
    this.downloadAndVerifyOverride,
    this.installApkOverride,
  });

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late TextEditingController _userCtrl;
  late TextEditingController _passCtrl;
  late TextEditingController _idLast4Ctrl;

  late TextEditingController _healthCtrl;
  late TextEditingController _careCtrl;
  late TextEditingController _innovCtrl;
  late TextEditingController _excellCtrl;

  bool _rememberPassword = true;
  bool _isLoading = false;
  bool _isCheckingUpdate = false;
  ReleaseInfo? _latestRelease;

  /// App 內更新流程狀態。
  _UpdatePhase _updatePhase = _UpdatePhase.idle;
  int _downloadedBytes = 0;
  int _totalBytes = 0;

  /// 更新操作按鈕是否正被按住（彈簧縮放回饋）。
  bool _actionPressed = false;

  /// 更新流程是否正在進行中（用以鎖定按鈕避免重複觸發）。
  bool get _isUpdating =>
      _updatePhase == _UpdatePhase.downloading ||
      _updatePhase == _UpdatePhase.verifying ||
      _updatePhase == _UpdatePhase.launching;

  @override
  void initState() {
    super.initState();
    final acc = widget.engine.session ?? {};
    _userCtrl = TextEditingController(text: acc['username'] ?? '');
    _passCtrl = TextEditingController(text: acc['password'] ?? '');
    _idLast4Ctrl = TextEditingController(text: acc['idLast4'] ?? '');

    final hist = widget.engine.graduation['history'] ?? {};
    _healthCtrl = TextEditingController(text: (hist['health'] ?? 0).toString());
    _careCtrl = TextEditingController(text: (hist['care'] ?? 0).toString());
    _innovCtrl = TextEditingController(text: (hist['innovation'] ?? 0).toString());
    _excellCtrl = TextEditingController(text: (hist['excellence'] ?? 0).toString());

    _latestRelease = widget.availableUpdate?.value;
    widget.availableUpdate?.addListener(_onAvailableUpdateChanged);
  }

  @override
  void didUpdateWidget(covariant SettingsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.availableUpdate != widget.availableUpdate) {
      oldWidget.availableUpdate?.removeListener(_onAvailableUpdateChanged);
      widget.availableUpdate?.addListener(_onAvailableUpdateChanged);
      _latestRelease = widget.availableUpdate?.value;
    }
  }

  @override
  void dispose() {
    widget.availableUpdate?.removeListener(_onAvailableUpdateChanged);
    _userCtrl.dispose();
    _passCtrl.dispose();
    _idLast4Ctrl.dispose();
    _healthCtrl.dispose();
    _careCtrl.dispose();
    _innovCtrl.dispose();
    _excellCtrl.dispose();
    super.dispose();
  }

  /// 主畫面通知器更新時同步版本資訊。
  void _onAvailableUpdateChanged() {
    if (!mounted) return;
    final info = widget.availableUpdate?.value;
    setState(() {
      _latestRelease = info;
      if (!_isUpdating) {
        _updatePhase = _UpdatePhase.idle;
      }
    });
  }

  Future<void> _handleLogin() async {
    final username = _userCtrl.text.trim();
    final password = _passCtrl.text;
    final idLast4 = _idLast4Ctrl.text.trim();

    if (username.isEmpty || password.isEmpty) {
      _showDialog(I18n.t('error'), '${I18n.t('label_username')} / ${I18n.t('label_password')}');
      return;
    }
    if (idLast4.isNotEmpty && !RegExp(r'^\d{4}$').hasMatch(idLast4)) {
      _showDialog(I18n.t('error'), I18n.t('hint_idlast4'));
      return;
    }

    setState(() => _isLoading = true);
    HapticFeedback.mediumImpact();

    try {
      final res = await widget.engine.api.login(username, password);
      final newSession = {
        'token': res['token'],
        'username': username,
        'password': _rememberPassword ? password : '',
        'emp_id': res['emp_id'] ?? username,
        'emp_nm': res['emp_nm'] ?? '',
        'emp_rl': res['emp_rl'] ?? 'Student',
        'idLast4': idLast4,
      };
      widget.engine.setSession(newSession);

      if (idLast4.isNotEmpty) {
        try {
          await widget.engine.ensureIdentity();
        } catch (_) {}
      }

      await widget.engine.persistConfig();
      await widget.engine.refreshLectures();
      _showDialog(
        I18n.t('login_success_title'),
        I18n.t('login_success_msg', params: {'name': res['emp_nm'] ?? username}),
      );
    } catch (e) {
      _showDialog(I18n.t('error'), e.toString().replaceAll('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  Future<void> _saveGraduationHistory() async {
    final h = int.tryParse(_healthCtrl.text.trim()) ?? 0;
    final c = int.tryParse(_careCtrl.text.trim()) ?? 0;
    final i = int.tryParse(_innovCtrl.text.trim()) ?? 0;
    final e = int.tryParse(_excellCtrl.text.trim()) ?? 0;

    widget.engine.graduation['history'] = {
      'health': h,
      'care': c,
      'innovation': i,
      'excellence': e,
      'total': h + c + i + e,
    };
    await widget.engine.persistConfig();
    HapticFeedback.lightImpact();
    _showDialog(I18n.t('btn_ok'), I18n.t('saved_credits_msg'));
  }

  @override
  Widget build(BuildContext context) {
    return CupertinoPageScaffold(
      backgroundColor: AppColors.background,
      child: AnimatedBuilder(
        animation: widget.engine,
        builder: (context, _) {
          final session = widget.engine.session;
          final isLoggedIn = session?['token'] != null;
          final logs = widget.engine.logs.reversed.take(60).toList();

          return CustomScrollView(
            physics: const BouncingScrollPhysics(parent: AlwaysScrollableScrollPhysics()),
            slivers: [
              CupertinoSliverNavigationBar(
                backgroundColor: AppColors.glassBar,
                border: const Border(bottom: BorderSide(color: AppColors.hairline, width: 0.5)),
                leading: Navigator.of(context).canPop()
                    ? CupertinoButton(
                        padding: EdgeInsets.zero,
                        minimumSize: const Size(44, 44),
                        onPressed: () => Navigator.of(context).maybePop(),
                        child: const Icon(CupertinoIcons.back, size: 22, color: AppColors.textPrimary),
                      )
                    : null,
                largeTitle: Text(I18n.t('settings_header'), style: const TextStyle(color: AppColors.textPrimary)),
              ),

              // 介面語言切換卡片 (Language Selection)
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
                  child: Container(
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: AppColors.surfaceBorder, width: 0.8),
                    ),
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          I18n.t('section_language'),
                          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                        ),
                        const SizedBox(height: 12),
                        SizedBox(
                          width: double.infinity,
                          child: CupertinoSlidingSegmentedControl<String>(
                            groupValue: I18n.currentMode,
                            backgroundColor: AppColors.surfaceElevated,
                            thumbColor: CupertinoColors.white,
                            children: {
                              'system': Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                                child: Text(
                                  I18n.t('lang_system'),
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600,
                                    color: I18n.currentMode == 'system' ? CupertinoColors.black : AppColors.textSecondary,
                                  ),
                                ),
                              ),
                              'zh': Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                                child: Text(
                                  I18n.t('lang_zh'),
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600,
                                    color: I18n.currentMode == 'zh' ? CupertinoColors.black : AppColors.textSecondary,
                                  ),
                                ),
                              ),
                              'en': Padding(
                                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                                child: Text(
                                  I18n.t('lang_en'),
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600,
                                    color: I18n.currentMode == 'en' ? CupertinoColors.black : AppColors.textSecondary,
                                  ),
                                ),
                              ),
                            },
                            onValueChanged: (v) {
                              if (v != null) {
                                HapticFeedback.selectionClick();
                                I18n.setLanguageMode(v);
                                setState(() {});
                              }
                            },
                          ),
                        ),
                        if (I18n.isSystemMode) ...[
                          const SizedBox(height: 10),
                          Text(
                            I18n.t('lang_system_desc', params: {'lang': I18n.detectedSystemLanguageName}),
                            style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ),

              // 帳號認證設定卡片
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                  child: Container(
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: AppColors.surfaceBorder, width: 0.8),
                    ),
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Text(
                              I18n.t('section_auth'),
                              style: const TextStyle(fontSize: 15, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                            ),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                              decoration: BoxDecoration(
                                color: isLoggedIn ? AppColors.accentGreen.withValues(alpha: 0.18) : AppColors.surfaceElevated,
                                borderRadius: BorderRadius.circular(6),
                              ),
                              child: Text(
                                isLoggedIn ? '${I18n.t('status_logged_in')} (${session!['emp_nm'] ?? session['username']})' : I18n.t('status_not_logged_in'),
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.bold,
                                  color: isLoggedIn ? AppColors.accentGreen : AppColors.textMuted,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 14),

                        // 學號輸入框
                        Text(I18n.t('label_username'), style: const TextStyle(fontSize: 12, color: AppColors.textSecondary)),
                        const SizedBox(height: 6),
                        CupertinoTextField(
                          controller: _userCtrl,
                          placeholder: I18n.t('hint_username'),
                          placeholderStyle: const TextStyle(color: AppColors.textMuted, fontSize: 13),
                          style: const TextStyle(color: AppColors.textPrimary, fontSize: 14),
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          decoration: BoxDecoration(
                            color: AppColors.surfaceElevated,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: AppColors.hairline, width: 0.5),
                          ),
                        ),
                        const SizedBox(height: 12),

                        // 密碼輸入框
                        Text(I18n.t('label_password'), style: const TextStyle(fontSize: 12, color: AppColors.textSecondary)),
                        const SizedBox(height: 6),
                        CupertinoTextField(
                          controller: _passCtrl,
                          placeholder: I18n.t('hint_password'),
                          placeholderStyle: const TextStyle(color: AppColors.textMuted, fontSize: 13),
                          obscureText: true,
                          style: const TextStyle(color: AppColors.textPrimary, fontSize: 14),
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          decoration: BoxDecoration(
                            color: AppColors.surfaceElevated,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: AppColors.hairline, width: 0.5),
                          ),
                        ),
                        const SizedBox(height: 12),

                        // 身分證末四碼輸入框
                        Text(I18n.t('label_idlast4'), style: const TextStyle(fontSize: 12, color: AppColors.textSecondary)),
                        const SizedBox(height: 6),
                        CupertinoTextField(
                          controller: _idLast4Ctrl,
                          placeholder: I18n.t('hint_idlast4'),
                          placeholderStyle: const TextStyle(color: AppColors.textMuted, fontSize: 13),
                          maxLength: 4,
                          keyboardType: TextInputType.number,
                          style: const TextStyle(color: AppColors.textPrimary, fontSize: 14),
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          decoration: BoxDecoration(
                            color: AppColors.surfaceElevated,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: AppColors.hairline, width: 0.5),
                          ),
                        ),
                        const SizedBox(height: 12),

                        // 記住密碼開關
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Expanded(
                              child: Text(
                                I18n.t('label_remember_pwd'),
                                style: const TextStyle(fontSize: 13, color: AppColors.textSecondary),
                              ),
                            ),
                            CupertinoSwitch(
                              value: _rememberPassword,
                              activeColor: AppColors.accentBlue,
                              onChanged: (val) {
                                HapticFeedback.selectionClick();
                                setState(() => _rememberPassword = val);
                              },
                            ),
                          ],
                        ),
                        const SizedBox(height: 16),

                        // 登入按鈕
                        SizedBox(
                          width: double.infinity,
                          child: CupertinoButton(
                            padding: const EdgeInsets.symmetric(vertical: 12),
                            color: CupertinoColors.white,
                            borderRadius: BorderRadius.circular(10),
                            onPressed: _isLoading ? null : _handleLogin,
                            child: _isLoading
                                ? const CupertinoActivityIndicator(color: CupertinoColors.black)
                                : Text(
                                    I18n.t('btn_login_verify'),
                                    style: const TextStyle(
                                      color: CupertinoColors.black,
                                      fontWeight: FontWeight.bold,
                                      fontSize: 14,
                                    ),
                                  ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),

              // 歷年素養補登卡片
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                  child: Container(
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: AppColors.surfaceBorder, width: 0.8),
                    ),
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          I18n.t('section_past_credits'),
                          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                        ),
                        const SizedBox(height: 8),
                        Text(
                          I18n.t('desc_past_credits'),
                          style: const TextStyle(fontSize: 12, color: AppColors.textMuted, height: 1.4),
                        ),
                        const SizedBox(height: 14),

                        Row(
                          children: [
                            _buildLitInput(I18n.t('filter_health'), _healthCtrl),
                            const SizedBox(width: 8),
                            _buildLitInput(I18n.t('filter_care'), _careCtrl),
                            const SizedBox(width: 8),
                            _buildLitInput(I18n.t('filter_innovation'), _innovCtrl),
                            const SizedBox(width: 8),
                            _buildLitInput(I18n.t('filter_excellence'), _excellCtrl),
                          ],
                        ),
                        const SizedBox(height: 14),

                        SizedBox(
                          width: double.infinity,
                          child: CupertinoButton(
                            padding: const EdgeInsets.symmetric(vertical: 11),
                            color: AppColors.surfaceElevated,
                            borderRadius: BorderRadius.circular(10),
                            onPressed: _saveGraduationHistory,
                            child: Text(
                              I18n.t('btn_save_past_credits'),
                              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),

              // 軟體版本與線上更新卡片（所有更新狀態皆固定於同一張卡片內完成）
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                  child: Container(
                    key: const ValueKey('update-card'),
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: AppColors.surfaceBorder, width: 0.8),
                    ),
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          I18n.t('section_app_updates'),
                          style: const TextStyle(color: AppColors.textPrimary, fontSize: 15, fontWeight: FontWeight.bold),
                        ),
                        const SizedBox(height: 12),

                        // 目前版本（固定顯示）
                        _buildVersionLine(
                          I18n.t('current_version_label', params: {'version': UpdateService.currentVersion}),
                          key: const ValueKey('update-current-version'),
                          color: AppColors.textSecondary,
                        ),

                        // 已發現新版本時，依序顯示最新版本、更新內容、狀態區與固定高度操作按鈕
                        if (_latestRelease != null && _latestRelease!.hasUpdate) ...[
                          const SizedBox(height: 6),
                          _buildVersionLine(
                            I18n.t('latest_version_label', params: {'version': _latestRelease!.tagName}),
                            key: const ValueKey('update-latest-version'),
                            color: AppColors.accentGreen,
                          ),
                          const SizedBox(height: 12),
                          Text(
                            I18n.t('release_notes_title'),
                            style: const TextStyle(fontSize: 12, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                          ),
                          const SizedBox(height: 6),
                          Container(
                            key: const ValueKey('release-notes-box'),
                            width: double.infinity,
                            constraints: const BoxConstraints(maxHeight: 150),
                            padding: const EdgeInsets.all(10),
                            decoration: BoxDecoration(
                              color: AppColors.background.withValues(alpha: 0.6),
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(color: AppColors.hairline, width: 0.5),
                            ),
                            child: SingleChildScrollView(
                              physics: const BouncingScrollPhysics(),
                              child: Text(
                                _latestRelease!.body.trim().isEmpty
                                    ? I18n.t('release_notes_empty')
                                    : _latestRelease!.body.trim(),
                                key: const ValueKey('release-notes-body'),
                                style: const TextStyle(fontSize: 12, color: AppColors.textSecondary, height: 1.5),
                              ),
                            ),
                          ),
                          const SizedBox(height: 12),

                          // 固定高度狀態區：下載進度、SHA-256 驗證、開啟安裝程式與完成提示皆在此切換
                          _buildUpdateStatusArea(),
                          const SizedBox(height: 12),

                          // 固定 44px 高度操作按鈕：按下時就地變成置中載入指示器
                          _buildUpdateActionButton(),
                        ] else ...[
                          const SizedBox(height: 8),
                          Text(
                            I18n.t('app_update_desc'),
                            style: const TextStyle(fontSize: 12, color: AppColors.textMuted, height: 1.4),
                          ),
                          const SizedBox(height: 12),

                          // 尚未發現新版本時，提供手動檢查更新（同樣固定 44px 高度）
                          SizedBox(
                            height: 44,
                            width: double.infinity,
                            child: CupertinoButton(
                              padding: EdgeInsets.zero,
                              color: CupertinoColors.white,
                              borderRadius: BorderRadius.circular(10),
                              onPressed: _isCheckingUpdate ? null : _handleCheckUpdate,
                              child: _isCheckingUpdate
                                  ? const CupertinoActivityIndicator(color: CupertinoColors.black)
                                  : Text(
                                      I18n.t('btn_check_update'),
                                      style: const TextStyle(
                                        fontSize: 13,
                                        fontWeight: FontWeight.bold,
                                        color: CupertinoColors.black,
                                      ),
                                    ),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ),

              // 系統紀錄卡片
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 96),
                  child: Container(
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: AppColors.surfaceBorder, width: 0.8),
                    ),
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Text(
                              I18n.t('section_logs'),
                              style: const TextStyle(fontSize: 15, fontWeight: FontWeight.bold, color: AppColors.textPrimary),
                            ),
                            CupertinoButton(
                              padding: EdgeInsets.zero,
                              child: Text(I18n.t('clear_logs'), style: const TextStyle(fontSize: 12, color: AppColors.textMuted)),
                              onPressed: () {
                                widget.engine.logs.clear();
                                setState(() {});
                              },
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Container(
                          height: 150,
                          decoration: BoxDecoration(
                            color: AppColors.surfaceElevated,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: AppColors.hairline, width: 0.5),
                          ),
                          child: logs.isEmpty
                              ? Center(
                                  child: Text(I18n.t('empty_logs'), style: const TextStyle(color: AppColors.textMuted, fontSize: 12)),
                                )
                              : ListView.builder(
                                  padding: const EdgeInsets.all(8),
                                  physics: const BouncingScrollPhysics(),
                                  itemCount: logs.length,
                                  itemBuilder: (context, idx) {
                                    final l = logs[idx];
                                    final time = (l['time'] ?? '').toString().split('T').last.split('.').first;
                                    final msg = (l['message'] ?? '').toString();
                                    final lvl = (l['level'] ?? 'info').toString();
                                    Color c = AppColors.textSecondary;
                                    if (lvl == 'error') c = AppColors.accentRed;
                                    if (lvl == 'warn') c = AppColors.accentOrange;

                                    return Padding(
                                      padding: const EdgeInsets.symmetric(vertical: 2),
                                      child: Text(
                                        '[$time] $msg',
                                        style: TextStyle(fontFamily: 'monospace', fontSize: 11, color: c),
                                      ),
                                    );
                                  },
                                ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  Future<void> _handleCheckUpdate() async {
    setState(() => _isCheckingUpdate = true);
    HapticFeedback.lightImpact();

    try {
      final info = await UpdateService.checkUpdate();
      if (!mounted) return;

      if (info == null) {
        _showDialog(I18n.t('error'), 'GitHub API error / Network offline');
        return;
      }

      setState(() => _latestRelease = info);
      if (info.hasUpdate) {
        // 同步通知主畫面顯示更新提示列。
        widget.availableUpdate?.value = info;
        HapticFeedback.lightImpact();
      } else {
        _showDialog(
          I18n.t('already_latest_title'),
          I18n.t('already_latest_msg', params: {'version': UpdateService.currentVersion}),
        );
      }
    } catch (e) {
      if (mounted) _showDialog(I18n.t('error'), e.toString());
    } finally {
      if (mounted) setState(() => _isCheckingUpdate = false);
    }
  }

  /// 下載進度比例；嚴格以 onProgress 回報的實際位元組計算，不使用任何計時器。
  double get _downloadFraction {
    if (_totalBytes <= 0) return 0.0;
    return (_downloadedBytes / _totalBytes).clamp(0.0, 1.0);
  }

  /// 下載進度百分比；同樣嚴格由實際位元組推算，四捨五入至整數。
  int get _downloadPercent => (_downloadFraction * 100).round();

  /// 建立版本資訊列（目前版本與最新版本共用同一種固定樣式）。
  Widget _buildVersionLine(String text, {required Key key, required Color color}) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: AppColors.background.withValues(alpha: 0.45),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: AppColors.hairline, width: 0.5),
      ),
      child: Text(
        text,
        key: key,
        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: color),
      ),
    );
  }

  /// 建立固定高度狀態區；所有更新階段皆在同一個區塊內就地切換。
  Widget _buildUpdateStatusArea() {
    Widget content;

    if (_updatePhase == _UpdatePhase.downloading) {
      content = Column(
        key: const ValueKey('update-status-downloading'),
        mainAxisAlignment: MainAxisAlignment.center,
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          ClipRRect(
            borderRadius: BorderRadius.circular(3),
            child: Container(
              key: const ValueKey('update-download-progress'),
              height: 6,
              width: double.infinity,
              color: AppColors.background,
              child: FractionallySizedBox(
                alignment: Alignment.centerLeft,
                widthFactor: _downloadFraction,
                child: Container(color: AppColors.accentGreen),
              ),
            ),
          ),
          const SizedBox(height: 8),
          Text(
            I18n.t('downloading_progress', params: {'percent': _downloadPercent}),
            key: const ValueKey('update-download-status'),
            style: const TextStyle(fontSize: 11, color: AppColors.textSecondary),
          ),
        ],
      );
    } else if (_updatePhase == _UpdatePhase.verifying) {
      content = Row(
        key: const ValueKey('update-verifying-status'),
        children: [
          const CupertinoActivityIndicator(radius: 8),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              I18n.t('verifying_sha256_status'),
              style: const TextStyle(fontSize: 11, color: AppColors.textSecondary),
            ),
          ),
        ],
      );
    } else if (_updatePhase == _UpdatePhase.launching) {
      content = Row(
        key: const ValueKey('update-launching-status'),
        children: [
          const CupertinoActivityIndicator(radius: 8),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              I18n.t('opening_installer_status'),
              style: const TextStyle(fontSize: 11, color: AppColors.textSecondary),
            ),
          ),
        ],
      );
    } else if (_updatePhase == _UpdatePhase.opened) {
      content = Row(
        key: const ValueKey('update-installer-opened'),
        children: [
          const Icon(
            CupertinoIcons.check_mark_circled_solid,
            key: ValueKey('update-installer-opened-icon'),
            size: 18,
            color: AppColors.accentGreen,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              I18n.t('installer_opened_msg'),
              style: const TextStyle(fontSize: 11, color: AppColors.textSecondary, height: 1.4),
            ),
          ),
        ],
      );
    } else {
      content = Text(
        I18n.t('update_ready_status'),
        key: const ValueKey('update-idle-status'),
        style: const TextStyle(fontSize: 11, color: AppColors.textMuted),
      );
    }

    return Container(
      key: const ValueKey('update-status-area'),
      width: double.infinity,
      height: 64,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: AppColors.background.withValues(alpha: 0.45),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: AppColors.hairline, width: 0.5),
      ),
      child: Align(
        alignment: Alignment.centerLeft,
        child: content,
      ),
    );
  }

  /// 建立固定 44px 高度的操作按鈕；按下時彈簧縮放並就地顯示載入指示器。
  ///
  /// 只有待命階段可再次觸發下載；下載、驗證與開啟安裝程式期間僅在原地
  /// 顯示載入指示器，完成後按鈕維持 44px 高度且不再重複下載。
  Widget _buildUpdateActionButton() {
    final busy = _isUpdating;
    final canStart = _updatePhase == _UpdatePhase.idle;
    final Color buttonColor = (busy || canStart) ? AppColors.accentGreen : AppColors.surfaceElevated;
    final Color labelColor = (busy || canStart) ? CupertinoColors.black : AppColors.textMuted;

    return SizedBox(
      height: 44,
      width: double.infinity,
      child: AnimatedScale(
        scale: _actionPressed ? 0.965 : 1.0,
        duration: const Duration(milliseconds: 160),
        curve: Curves.easeOutBack,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapDown: !canStart
              ? null
              : (_) {
                  setState(() => _actionPressed = true);
                  HapticFeedback.lightImpact();
                },
          onTapUp: !canStart ? null : (_) => setState(() => _actionPressed = false),
          onTapCancel: !canStart ? null : () => setState(() => _actionPressed = false),
          onTap: !canStart ? null : _handleDownloadAndInstall,
          child: Container(
            key: const ValueKey('btn-download-install'),
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: buttonColor,
              borderRadius: BorderRadius.circular(10),
            ),
            child: busy
                ? const CupertinoActivityIndicator(
                    key: ValueKey('update-action-spinner'),
                    color: CupertinoColors.black,
                  )
                : Text(
                    I18n.t('btn_download_install'),
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.bold,
                      color: labelColor,
                    ),
                  ),
          ),
        ),
      ),
    );
  }

  /// 下載、SHA-256 驗證並呼叫系統安裝程式的完整流程。
  Future<void> _handleDownloadAndInstall() async {
    final info = _latestRelease;
    if (info == null || !info.hasUpdate || _updatePhase != _UpdatePhase.idle) return;

    setState(() {
      _updatePhase = _UpdatePhase.downloading;
      _downloadedBytes = 0;
      _totalBytes = info.apkSize > 0 ? info.apkSize : 0;
    });

    try {
      final downloader = widget.downloadAndVerifyOverride ??
          (ReleaseInfo target, void Function(String, double, int, int) onProgress) {
            return UpdateService.downloadAndVerifyApk(target, onProgress: onProgress);
          };
      final filePath = await downloader(info, _onUpdateProgress);
      if (!mounted) return;

      setState(() => _updatePhase = _UpdatePhase.launching);
      await _launchInstaller(filePath);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _updatePhase = _UpdatePhase.idle;
        _downloadedBytes = 0;
      });
      _showDialog(I18n.t('download_failed_title'), e.toString().replaceAll('Exception: ', ''));
    }
  }

  /// 接收串流下載與校驗進度並即時更新介面（僅使用實際位元組）。
  void _onUpdateProgress(String phase, double progress, int received, int total) {
    if (!mounted) return;
    setState(() {
      _updatePhase = phase == 'verifying' ? _UpdatePhase.verifying : _UpdatePhase.downloading;
      _downloadedBytes = received;
      if (total > 0) {
        _totalBytes = total;
      }
    });
  }

  /// 呼叫原生安裝程式；缺少安裝權限時引導使用者開啟並自動重試。
  Future<void> _launchInstaller(String filePath) async {
    final installer = widget.installApkOverride ?? NativeBridge.installApk;
    var result = await installer(filePath);
    if (!mounted) return;

    while (result == InstallApkResult.permissionRequired) {
      final retry = await _showInstallPermissionDialog();
      if (!mounted) return;
      if (!retry) {
        setState(() {
          _updatePhase = _UpdatePhase.idle;
          _downloadedBytes = 0;
        });
        return;
      }
      setState(() => _updatePhase = _UpdatePhase.launching);
      result = await installer(filePath);
      if (!mounted) return;
    }

    if (result == InstallApkResult.launched) {
      HapticFeedback.mediumImpact();
      setState(() => _updatePhase = _UpdatePhase.opened);
      return;
    }

    setState(() {
      _updatePhase = _UpdatePhase.idle;
      _downloadedBytes = 0;
    });
    _showDialog(
      I18n.t('install_hint_title'),
      I18n.t(
        'install_hint_msg',
        params: {
          'error': I18n.isEn ? 'System did not return an install result' : '系統未回傳安裝結果',
        },
      ),
    );
  }

  /// 顯示安裝權限引導對話框；回傳使用者是否選擇重試。
  Future<bool> _showInstallPermissionDialog() async {
    final retry = await showCupertinoDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text(I18n.t('install_permission_title')),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(I18n.t('install_permission_msg')),
        ),
        actions: [
          CupertinoDialogAction(
            child: Text(I18n.t('btn_cancel')),
            onPressed: () => Navigator.pop(ctx, false),
          ),
          CupertinoDialogAction(
            key: const ValueKey('btn-retry-install'),
            isDefaultAction: true,
            child: Text(I18n.t('btn_retry_install')),
            onPressed: () => Navigator.pop(ctx, true),
          ),
        ],
      ),
    );
    return retry ?? false;
  }

  Widget _buildLitInput(String label, TextEditingController ctrl) {
    return Expanded(
      child: Column(
        children: [
          Text(label, style: const TextStyle(fontSize: 11, color: AppColors.textSecondary)),
          const SizedBox(height: 4),
          CupertinoTextField(
            controller: ctrl,
            textAlign: TextAlign.center,
            keyboardType: TextInputType.number,
            style: const TextStyle(color: AppColors.textPrimary, fontSize: 14, fontWeight: FontWeight.bold),
            padding: const EdgeInsets.symmetric(vertical: 8),
            decoration: BoxDecoration(
              color: AppColors.surfaceElevated,
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: AppColors.hairline, width: 0.5),
            ),
          ),
        ],
      ),
    );
  }

  void _showDialog(String title, String msg) {
    if (!mounted) return;
    showCupertinoDialog(
      context: context,
      builder: (context) => CupertinoAlertDialog(
        title: Text(title),
        content: Text(msg),
        actions: [
          CupertinoDialogAction(
            child: Text(I18n.t('btn_ok')),
            onPressed: () => Navigator.pop(context),
          ),
        ],
      ),
    );
  }
}
