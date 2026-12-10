import 'package:flutter_test/flutter_test.dart';
import 'package:asia_lecture_grabber/config/i18n.dart';

void main() {
  group('I18n 多語言國際化測試', () {
    setUp(() {
      I18n.mode.value = 'zh';
      I18n.currentLang.value = 'zh';
    });

    test('繁體中文翻譯', () {
      expect(I18n.isEn, isFalse);
      expect(I18n.t('app_title'), equals('亞洲大學講座助手'));
      expect(I18n.t('tab_lectures'), equals('講座情報'));
      expect(I18n.t('btn_update_now'), equals('立即在 App 內更新'));
      expect(I18n.t('lang_system'), equals('跟隨系統'));
    });

    test('手動切換至英文語系', () {
      I18n.setLanguageMode('en');
      expect(I18n.currentMode, equals('en'));
      expect(I18n.isSystemMode, isFalse);
      expect(I18n.isEn, isTrue);
      expect(I18n.t('app_title'), equals('AU Lecture Grabber'));
      expect(I18n.t('tab_lectures'), equals('Lectures'));
      expect(I18n.t('btn_update_now'), equals('Update In-App Now'));
      expect(I18n.t('lang_system'), equals('System'));
    });

    test('跟隨系統模式運作', () {
      I18n.setLanguageMode('system');
      expect(I18n.currentMode, equals('system'));
      expect(I18n.isSystemMode, isTrue);
      expect(I18n.detectedSystemLanguageName, isNotEmpty);
    });

    test('支援參數替換', () {
      I18n.setLanguageMode('zh');
      expect(
        I18n.t('update_found_title', params: {'version': 'v1.4.0'}),
        equals('發現新版本 v1.4.0'),
      );

      I18n.setLanguageMode('en');
      expect(
        I18n.t('update_found_title', params: {'version': 'v1.4.0'}),
        equals('New Version v1.4.0 Available'),
      );
    });

    test('App 內更新流程字串具備中英文對照', () {
      const keys = [
        'update_banner_available',
        'update_banner_tap',
        'release_notes_title',
        'release_notes_empty',
        'btn_download_install',
        'verifying_sha256_status',
        'launching_installer_status',
        'install_permission_title',
        'install_permission_msg',
        'btn_retry_install',
        'installer_opened_title',
        'installer_opened_msg',
      ];

      I18n.setLanguageMode('zh');
      for (final key in keys) {
        expect(I18n.t(key), isNot(equals(key)), reason: '缺少繁體中文鍵：$key');
      }
      expect(I18n.t('btn_check_update'), equals('立即檢查'));
      expect(
        I18n.t('update_banner_available', params: {'version': 'v1.5.0'}),
        equals('有可用的更新 v1.5.0'),
      );
      expect(I18n.t('update_banner_tap'), equals('點擊前往更新'));
      expect(I18n.t('release_notes_title'), equals('更新內容'));
      expect(I18n.t('release_notes_empty'), equals('本次發布未提供更新說明'));
      expect(I18n.t('btn_download_install'), equals('下載並安裝'));
      expect(I18n.t('verifying_sha256_status'), equals('正在驗證 SHA-256 校驗碼...'));
      expect(I18n.t('launching_installer_status'), equals('正在開啟系統安裝程式...'));
      expect(I18n.t('install_permission_title'), equals('需要安裝權限'));
      expect(
        I18n.t('install_permission_msg'),
        equals('請在系統設定中允許此應用程式安裝未知來源套件，完成後點擊「重試安裝」。'),
      );
      expect(I18n.t('btn_retry_install'), equals('允許安裝 / 重試'));
      expect(I18n.t('installer_opened_title'), equals('安裝程式已開啟'));
      expect(
        I18n.t('installer_opened_msg'),
        equals('安裝程式已開啟，請依系統畫面指示完成更新。'),
      );

      I18n.setLanguageMode('en');
      for (final key in keys) {
        expect(I18n.t(key), isNot(equals(key)), reason: '缺少英文鍵：$key');
      }
      expect(I18n.t('btn_check_update'), equals('Check Now'));
      expect(
        I18n.t('update_banner_available', params: {'version': 'v1.5.0'}),
        equals('Update available v1.5.0'),
      );
      expect(I18n.t('update_banner_tap'), equals('Tap to update'));
      expect(I18n.t('release_notes_title'), equals('Release Notes'));
      expect(I18n.t('release_notes_empty'), equals('No release notes provided'));
      expect(I18n.t('btn_download_install'), equals('Download & install'));
      expect(I18n.t('verifying_sha256_status'), equals('Verifying SHA-256 checksum...'));
      expect(I18n.t('launching_installer_status'), equals('Opening system installer...'));
      expect(I18n.t('install_permission_title'), equals('Install Permission Required'));
      expect(
        I18n.t('install_permission_msg'),
        equals('Please allow installing unknown apps in system settings, then tap Retry Install.'),
      );
      expect(I18n.t('btn_retry_install'), equals('Retry Install'));
      expect(I18n.t('installer_opened_title'), equals('Installer Opened'));
      expect(
        I18n.t('installer_opened_msg'),
        equals('Installer opened. Follow the system prompt to complete the update.'),
      );
    });

    test('查無鍵名時優雅回退', () {
      expect(I18n.t('non_existing_key'), equals('non_existing_key'));
    });
  });
}
