import 'package:flutter/services.dart';

/// 原生安裝流程的呼叫結果。
///
/// 對應 Android 端 MethodChannel 回傳值：
/// - `launched` 或 `true`：已成功叫起系統安裝畫面。
/// - `permissionRequired`：缺少「安裝未知來源應用程式」權限，需引導使用者前往設定。
/// - 其他任何回傳值或呼叫例外：一律視為 [error]，由呼叫端顯示失敗提示。
enum InstallApkResult { launched, permissionRequired, error }

/// Flutter 與原生 Android 之間的唯一橋接層。
///
/// 所有原生能力皆集中於此，避免其他服務各自持有 MethodChannel 而造成
/// 通道名稱漂移。任何原生端例外（[PlatformException]、[MissingPluginException]）
/// 都會被吸收並轉換為安全的預設值，讓呼叫端不需要自行處理平台差異。
class NativeBridge {
  NativeBridge._();

  /// 與 `MainActivity.kt` 對齊的原生通道名稱。
  static const MethodChannel channel = MethodChannel('com.asia.lecturegrabber/installer');

  /// 查詢目前是否已取得「安裝未知來源應用程式」權限。
  ///
  /// 原生端未實作此方法、發生例外或回傳空值時，一律回傳 `false`，
  /// 由上層以「引導使用者開啟權限」的方式處理。
  static Future<bool> canInstallPackages() async {
    try {
      final res = await channel.invokeMethod<bool>('canInstallPackages');
      return res ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }

  /// 取得 App 專屬快取目錄之本機絕對路徑。
  ///
  /// 原生端未實作、發生例外或回傳空字串時回傳 `null`，
  /// 由呼叫端自行退回 `Directory.systemTemp`。
  static Future<String?> getAppCacheDir() async {
    try {
      final res = await channel.invokeMethod<String>('getAppCacheDir');
      if (res == null || res.trim().isEmpty) {
        return null;
      }
      return res;
    } on PlatformException {
      return null;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 呼叫原生端啟動 APK 安裝流程。
  ///
  /// 將回傳值正規化為 [InstallApkResult]：
  /// 字串 `'launched'` 與布林 `true` 皆代表已啟動安裝；字串
  /// `'permissionRequired'` 代表需要安裝權限；其餘值或任何例外皆為 [error]。
  static Future<InstallApkResult> installApk(String filePath) async {
    try {
      final res = await channel.invokeMethod<Object?>('installApk', <String, Object?>{
        'filePath': filePath,
      });
      if (res == 'launched' || res == true) {
        return InstallApkResult.launched;
      }
      if (res == 'permissionRequired') {
        return InstallApkResult.permissionRequired;
      }
      return InstallApkResult.error;
    } on PlatformException {
      return InstallApkResult.error;
    } on MissingPluginException {
      return InstallApkResult.error;
    } catch (_) {
      return InstallApkResult.error;
    }
  }

  /// 呼叫原生端以外部瀏覽器或對應 App 開啟 [url]。
  ///
  /// 成功回傳 `true`；原生端回傳 `false`、空值或發生例外時回傳 `false`。
  static Future<bool> openUrl(String url) async {
    try {
      final res = await channel.invokeMethod<bool>('openUrl', <String, Object?>{
        'url': url,
      });
      return res ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }
}
