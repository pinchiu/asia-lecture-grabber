import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:asia_lecture_grabber/backend/native_bridge.dart';

/// 取得測試用二進位訊息橋接器，用來攔截 MethodChannel 呼叫。
TestDefaultBinaryMessenger get _messenger =>
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

/// 安裝指定之模擬原生處理器。
void _mockHandler(Future<Object?> Function(MethodCall call) handler) {
  _messenger.setMockMethodCallHandler(NativeBridge.channel, handler);
}

/// 移除模擬原生處理器，避免案例之間互相污染。
void _clearHandler() {
  _messenger.setMockMethodCallHandler(NativeBridge.channel, null);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(_clearHandler);

  group('NativeBridge.installApk 結果正規化', () {
    test('原生回傳字串 launched 視為已啟動安裝', () async {
      _mockHandler((call) async => 'launched');

      final result = await NativeBridge.installApk('/data/app/app-update.apk');

      expect(result, equals(InstallApkResult.launched));
    });

    test('原生回傳布林 true 亦視為已啟動安裝', () async {
      _mockHandler((call) async => true);

      final result = await NativeBridge.installApk('/data/app/app-update.apk');

      expect(result, equals(InstallApkResult.launched));
    });

    test('原生回傳 permissionRequired 代表需要安裝權限', () async {
      _mockHandler((call) async => 'permissionRequired');

      final result = await NativeBridge.installApk('/data/app/app-update.apk');

      expect(result, equals(InstallApkResult.permissionRequired));
    });

    test('原生回傳 false、null 或未知字串一律視為錯誤', () async {
      _mockHandler((call) async => false);
      expect(await NativeBridge.installApk('/tmp/a.apk'), equals(InstallApkResult.error));

      _mockHandler((call) async => null);
      expect(await NativeBridge.installApk('/tmp/a.apk'), equals(InstallApkResult.error));

      _mockHandler((call) async => 'unexpected');
      expect(await NativeBridge.installApk('/tmp/a.apk'), equals(InstallApkResult.error));

      _mockHandler((call) async => 123);
      expect(await NativeBridge.installApk('/tmp/a.apk'), equals(InstallApkResult.error));
    });

    test('原生拋出 PlatformException 時回傳錯誤而非崩潰', () async {
      _mockHandler((call) async {
        throw PlatformException(code: 'INSTALL_FAILED', message: '安裝失敗');
      });

      final result = await NativeBridge.installApk('/tmp/a.apk');

      expect(result, equals(InstallApkResult.error));
    });

    test('原生方法不存在（MissingPluginException）時回傳錯誤', () async {
      _mockHandler((call) async {
        throw MissingPluginException('installApk 未實作');
      });

      final result = await NativeBridge.installApk('/tmp/a.apk');

      expect(result, equals(InstallApkResult.error));
    });

    test('呼叫時傳遞正確的方法名稱與 filePath 參數', () async {
      final calls = <MethodCall>[];
      _mockHandler((call) async {
        calls.add(call);
        return 'launched';
      });

      await NativeBridge.installApk('/storage/emulated/0/Download/app.apk');

      expect(calls, hasLength(1));
      expect(calls.single.method, equals('installApk'));
      expect(calls.single.arguments, equals(<String, Object?>{'filePath': '/storage/emulated/0/Download/app.apk'}));
    });
  });

  group('NativeBridge.canInstallPackages', () {
    test('原生回傳 true 時表示已具備安裝權限', () async {
      _mockHandler((call) async => true);
      expect(await NativeBridge.canInstallPackages(), isTrue);
    });

    test('原生回傳 false 或 null 時表示尚未具備安裝權限', () async {
      _mockHandler((call) async => false);
      expect(await NativeBridge.canInstallPackages(), isFalse);

      _mockHandler((call) async => null);
      expect(await NativeBridge.canInstallPackages(), isFalse);
    });

    test('原生例外時採 fail-closed 回傳 false', () async {
      _mockHandler((call) async {
        throw PlatformException(code: 'QUERY_FAILED');
      });
      expect(await NativeBridge.canInstallPackages(), isFalse);

      _mockHandler((call) async {
        throw MissingPluginException('canInstallPackages 未實作');
      });
      expect(await NativeBridge.canInstallPackages(), isFalse);
    });

    test('呼叫方法名稱為 canInstallPackages', () async {
      String? methodName;
      _mockHandler((call) async {
        methodName = call.method;
        return true;
      });

      await NativeBridge.canInstallPackages();

      expect(methodName, equals('canInstallPackages'));
    });
  });

  group('NativeBridge.getAppCacheDir', () {
    test('原生回傳路徑時原樣回傳', () async {
      _mockHandler((call) async => '/data/user/0/com.asia.lecturegrabber/cache');

      final dir = await NativeBridge.getAppCacheDir();

      expect(dir, equals('/data/user/0/com.asia.lecturegrabber/cache'));
    });

    test('原生回傳空字串或 null 時回傳 null', () async {
      _mockHandler((call) async => '');
      expect(await NativeBridge.getAppCacheDir(), isNull);

      _mockHandler((call) async => '   ');
      expect(await NativeBridge.getAppCacheDir(), isNull);

      _mockHandler((call) async => null);
      expect(await NativeBridge.getAppCacheDir(), isNull);
    });

    test('原生例外或方法不存在時回傳 null 供上層退回暫存目錄', () async {
      _mockHandler((call) async {
        throw PlatformException(code: 'CACHE_FAILED');
      });
      expect(await NativeBridge.getAppCacheDir(), isNull);

      _mockHandler((call) async {
        throw MissingPluginException('getAppCacheDir 未實作');
      });
      expect(await NativeBridge.getAppCacheDir(), isNull);
    });

    test('呼叫方法名稱為 getAppCacheDir', () async {
      String? methodName;
      _mockHandler((call) async {
        methodName = call.method;
        return '/cache';
      });

      await NativeBridge.getAppCacheDir();

      expect(methodName, equals('getAppCacheDir'));
    });
  });

  group('NativeBridge.openUrl', () {
    test('原生回傳 true 表示已成功開啟外部應用', () async {
      _mockHandler((call) async => true);
      expect(await NativeBridge.openUrl('https://example.com'), isTrue);
    });

    test('原生回傳 false 或 null 時回傳 false', () async {
      _mockHandler((call) async => false);
      expect(await NativeBridge.openUrl('https://example.com'), isFalse);

      _mockHandler((call) async => null);
      expect(await NativeBridge.openUrl('https://example.com'), isFalse);
    });

    test('原生例外時回傳 false', () async {
      _mockHandler((call) async {
        throw PlatformException(code: 'OPEN_FAILED');
      });
      expect(await NativeBridge.openUrl('https://example.com'), isFalse);

      _mockHandler((call) async {
        throw MissingPluginException('openUrl 未實作');
      });
      expect(await NativeBridge.openUrl('https://example.com'), isFalse);
    });

    test('呼叫時傳遞正確的方法名稱與 url 參數', () async {
      MethodCall? captured;
      _mockHandler((call) async {
        captured = call;
        return true;
      });

      await NativeBridge.openUrl('https://github.com/pinchiu/asia-lecture-grabber');

      expect(captured, isNotNull);
      expect(captured!.method, equals('openUrl'));
      expect(
        captured!.arguments,
        equals(<String, Object?>{'url': 'https://github.com/pinchiu/asia-lecture-grabber'}),
      );
    });
  });

  group('NativeBridge 通道契約', () {
    test('通道名稱與原生 MainActivity 完全一致', () {
      expect(NativeBridge.channel.name, equals('com.asia.lecturegrabber/installer'));
    });
  });
}
