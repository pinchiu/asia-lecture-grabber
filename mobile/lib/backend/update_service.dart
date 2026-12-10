import 'dart:convert';
import 'dart:io';

import 'native_bridge.dart';

export 'native_bridge.dart' show InstallApkResult, NativeBridge;

/// 儲存 GitHub 最新版本發布之詳細資訊。
class ReleaseInfo {
  /// 版本標籤名稱（如 `'v1.3.3'`）。
  final String tagName;

  /// 發布標題文字。
  final String name;

  /// 發布更新日誌與說明內文。
  final String body;

  /// APK 安裝包下載位址。
  final String apkUrl;

  /// 安裝包檔案位元組大小。
  final int apkSize;

  /// GitHub 發布頁面網址。
  final String htmlUrl;

  /// 是否存在比本機更新的版本。
  final bool hasUpdate;

  /// 對應 APK 的 SHA-256 校驗檔下載位址；無對應資產時為空字串。
  final String sha256Url;

  /// 建立版本發布資訊物件。
  ///
  /// 包含 [tagName]、[name]、[body]、[apkUrl]、[apkSize]、[htmlUrl]、
  /// [hasUpdate] 與選填的 [sha256Url]（預設為空字串，代表略過校驗）。
  ReleaseInfo({
    required this.tagName,
    required this.name,
    required this.body,
    required this.apkUrl,
    required this.apkSize,
    required this.htmlUrl,
    required this.hasUpdate,
    this.sha256Url = '',
  });
}

/// 提供 GitHub 遠端版本檢查、APK 下載進度回報、SHA-256 校驗與原生安裝引導之服務。
class UpdateService {
  UpdateService._();

  /// 當前 App 運行的版本識別字串。
  static const String currentVersion = '1.4.1';

  /// GitHub Releases 最新版本之 REST API 查詢端點。
  static const String repoApiUrl =
      'https://api.github.com/repos/pinchiu/asia-lecture-grabber/releases/latest';

  /// SHA-256 內部實作所需的 64 個回合常數（FIPS 180-4）。
  static const List<int> _sha256K = <int>[
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
    0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
    0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  /// 檢查 GitHub 是否有新版本釋出。
  ///
  /// [apiUrl] 可覆寫查詢端點（測試或企業代理使用）；[currentVersionOverride]
  /// 可覆寫本地版本。查詢失敗、狀態碼非 200 或 JSON 解析失敗時回傳 `null`。
  static Future<ReleaseInfo?> checkUpdate({
    String? apiUrl,
    String? currentVersionOverride,
  }) async {
    final endpoint = (apiUrl == null || apiUrl.trim().isEmpty) ? repoApiUrl : apiUrl;
    final localVersion = currentVersionOverride ?? currentVersion;
    final client = HttpClient();
    client.connectionTimeout = const Duration(seconds: 12);

    try {
      final request = await client.getUrl(Uri.parse(endpoint));
      request.headers.set('User-Agent', 'AsiaLectureGrabberApp/$currentVersion');
      request.headers.set('Accept', 'application/vnd.github.v3+json');

      final response = await request.close();
      if (response.statusCode != 200) {
        await response.drain<void>();
        return null;
      }

      final bodyString = await response.transform(utf8.decoder).join();
      final decoded = jsonDecode(bodyString);
      if (decoded is! Map) return null;

      return _parseRelease(decoded, localVersion);
    } catch (_) {
      return null;
    } finally {
      client.close();
    }
  }

  /// 將 GitHub Releases JSON 解析為 [ReleaseInfo]。
  ///
  /// APK 與 SHA-256 資產皆以名稱比對：先找出 `.apk`，再優先尋找同名加
  /// `.sha256` 結尾的資產；若無同名資產則退回任何 `.sha256` 結尾者。
  static ReleaseInfo _parseRelease(Map<dynamic, dynamic> json, String localVersion) {
    final tagName = (json['tag_name'] ?? '').toString();
    final name = (json['name'] ?? tagName).toString();
    final body = (json['body'] ?? '').toString();
    final htmlUrl = (json['html_url'] ?? '').toString();

    String apkUrl = '';
    String apkName = '';
    int apkSize = 0;
    String sha256Url = '';

    final Map<String, Map<dynamic, dynamic>> assetsByName = <String, Map<dynamic, dynamic>>{};
    final assets = (json['assets'] is List) ? (json['assets'] as List) : const <dynamic>[];
    for (final asset in assets) {
      if (asset is! Map) continue;
      final aName = (asset['name'] ?? '').toString();
      if (aName.isEmpty) continue;
      assetsByName[aName] = asset;
    }

    for (final entry in assetsByName.entries) {
      if (entry.key.toLowerCase().endsWith('.apk')) {
        apkName = entry.key;
        apkUrl = (entry.value['browser_download_url'] ?? '').toString();
        apkSize = int.tryParse((entry.value['size'] ?? 0).toString()) ?? 0;
        break;
      }
    }

    if (apkName.isNotEmpty) {
      final direct = assetsByName['$apkName.sha256'];
      if (direct != null) {
        sha256Url = (direct['browser_download_url'] ?? '').toString();
      }
    }
    if (sha256Url.isEmpty) {
      for (final entry in assetsByName.entries) {
        if (!entry.key.toLowerCase().endsWith('.sha256')) continue;
        final candidate = (entry.value['browser_download_url'] ?? '').toString();
        if (candidate.isNotEmpty) {
          sha256Url = candidate;
          break;
        }
      }
    }

    return ReleaseInfo(
      tagName: tagName,
      name: name,
      body: body,
      apkUrl: apkUrl,
      apkSize: apkSize,
      htmlUrl: htmlUrl,
      hasUpdate: isNewer(tagName, localVersion),
      sha256Url: sha256Url,
    );
  }

  /// 下載 APK 檔案並即時回報進度。
  ///
  /// 向 [downloadUrl] 發送 GET 請求，並透過回呼函式 [onProgress] 回報進度比率
  /// （0.0 ~ 1.0，總長度未知時為 -1.0）、已接收位元組數與總位元組數。
  /// 下載完成後回傳暫存檔案之本機路徑。若 HTTP 狀態碼非 200 則拋出 [Exception]。
  static Future<String> downloadApk(
    String downloadUrl, {
    required void Function(double progress, int received, int total) onProgress,
  }) async {
    final saveFile = File('${Directory.systemTemp.path}/app-update.apk');
    await _downloadToFile(
      downloadUrl,
      saveFile,
      onProgress: (double progress, int received, int total) {
        onProgress(progress, received, total);
      },
    );
    return saveFile.path;
  }

  /// 驗證 APK 完整性。
  ///
  /// 回傳 `true` 代表 [actual] 與 [expected] 正規化後完全相符；任一為空或
  /// 格式不符時回傳 `false`（fail-closed）。
  static bool verifySha256(String actual, String expected) {
    final a = actual.trim().toLowerCase();
    final b = expected.trim().toLowerCase();
    if (a.length != 64 || b.length != 64) return false;
    return a == b;
  }

  /// 計算位元組清單之 SHA-256 十六進位摘要（純 Dart 實作）。
  static String sha256Bytes(List<int> bytes) {
    final hasher = _Sha256();
    hasher.update(bytes);
    return _toHex(hasher.digest());
  }

  /// 以串流方式計算檔案之 SHA-256 十六進位摘要。
  ///
  /// 逐塊讀取檔案，不將整個 APK 載入記憶體。
  static Future<String> sha256File(File file) async {
    final hasher = _Sha256();
    await for (final chunk in file.openRead()) {
      hasher.update(chunk);
    }
    return _toHex(hasher.digest());
  }

  /// 解析 `.sha256` 校驗檔內容。
  ///
  /// 支援兩種格式：
  /// - `<64 位十六進位>  <檔名>`（`sha256sum` 標準輸出，可帶 `*` 二進位標記）
  /// - 純粹的 `<64 位十六進位>`
  ///
  /// 回傳小寫十六進位字串；格式不符或找不到有效行時回傳 `null`。
  static String? parseSha256Text(String content) {
    final lines = content.split(RegExp(r'\r?\n'));
    for (final rawLine in lines) {
      final line = rawLine.trim();
      if (line.isEmpty) continue;
      final match = RegExp(r'^([0-9a-fA-F]{64})(?:\s+(?:\*?\S.*))?$').firstMatch(line);
      if (match == null) continue;
      return match.group(1)!.toLowerCase();
    }
    return null;
  }

  /// 下載 APK 並（在提供 [ReleaseInfo.sha256Url] 時）驗證 SHA-256。
  ///
  /// 流程：
  /// 1. `phase = 'downloading'`：串流寫入 [targetDir]（未提供時依序退回
  ///    `NativeBridge.getAppCacheDir()` 與 `Directory.systemTemp`）。
  /// 2. `phase = 'verifying'`：下載 `.sha256` 校驗檔並比對。
  /// 3. 校驗失敗、校驗檔缺失或格式錯誤時，**先刪除已下載的 APK 再拋出例外**
  ///    （fail-closed，避免半成品被誤裝）。
  ///
  /// 成功時回傳本機 APK 檔案路徑。
  static Future<String> downloadAndVerifyApk(
    ReleaseInfo info, {
    required void Function(String phase, double progress, int received, int total) onProgress,
    Directory? targetDir,
  }) async {
    if (info.apkUrl.trim().isEmpty) {
      throw Exception('安裝包下載位址為空，無法下載');
    }

    final dir = await _resolveTargetDir(targetDir);
    final saveFile = File('${dir.path}${Platform.pathSeparator}app-update.apk');

    try {
      await _downloadToFile(
        info.apkUrl,
        saveFile,
        onProgress: (double progress, int received, int total) {
          onProgress('downloading', progress, received, total);
        },
      );

      if (info.sha256Url.trim().isNotEmpty) {
        int fileLength = 0;
        try {
          fileLength = await saveFile.length();
        } catch (_) {
          fileLength = 0;
        }
        onProgress('verifying', 1.0, fileLength, fileLength);

        final expected = await _fetchSha256Digest(info.sha256Url);
        if (expected == null) {
          await _deleteQuietly(saveFile);
          throw Exception('SHA-256 校驗檔內容格式錯誤，已刪除下載檔案');
        }

        final actual = await sha256File(saveFile);
        if (!verifySha256(actual, expected)) {
          await _deleteQuietly(saveFile);
          throw Exception('APK SHA-256 校驗失敗，已刪除下載檔案');
        }
      }

      return saveFile.path;
    } catch (_) {
      // fail-closed：任何失敗都不留下可能被誤裝的半成品。
      await _deleteQuietly(saveFile);
      rethrow;
    }
  }

  /// 呼叫 Android 系統套件安裝程式。
  ///
  /// 委派 [NativeBridge.installApk]，呼叫端依 [InstallApkResult] 決定是否
  /// 引導使用者開啟安裝權限或顯示錯誤。
  static Future<InstallApkResult> installApk(String filePath) {
    return NativeBridge.installApk(filePath);
  }

  /// 呼叫外部瀏覽器開啟指定之網址。
  ///
  /// 委派 [NativeBridge.openUrl]；成功回傳 `true`，失敗回傳 `false`。
  static Future<bool> openUrl(String url) {
    return NativeBridge.openUrl(url);
  }

  /// 比較版本號碼以判定遠端版本是否新於本地版本。
  ///
  /// 解析 [remoteTag] 與 [localVer]，依序比對主版號、次版號與修訂版號。
  /// 若遠端版本較新則回傳 `true`；若版本相同或遠端較舊則回傳 `false`。
  static bool isNewer(String remoteTag, String localVer) {
    final r = parseVersion(remoteTag);
    final l = parseVersion(localVer);

    for (int i = 0; i < 3; i++) {
      if (r[i] > l[i]) return true;
      if (r[i] < l[i]) return false;
    }
    return false;
  }

  /// 解析版本號碼字串為整數三元組。
  ///
  /// 過濾 [ver] 中非數字與句點之字元，回傳長度為 3 之整數陣列（`[major, minor, patch]`）。
  static List<int> parseVersion(String ver) {
    final clean = ver.replaceAll(RegExp(r'[^0-9.]'), '');
    final parts = clean.split('.');
    final result = [0, 0, 0];
    for (int i = 0; i < parts.length && i < 3; i++) {
      result[i] = int.tryParse(parts[i]) ?? 0;
    }
    return result;
  }

  /// 決定 APK 下載目錄。
  ///
  /// 優先使用 [preferred]；其次為原生快取目錄；最後退回系統暫存目錄。
  static Future<Directory> _resolveTargetDir(Directory? preferred) async {
    if (preferred != null) {
      if (!await preferred.exists()) {
        await preferred.create(recursive: true);
      }
      return preferred;
    }

    String? nativePath;
    try {
      nativePath = await NativeBridge.getAppCacheDir();
    } catch (_) {
      nativePath = null;
    }
    if (nativePath != null && nativePath.trim().isNotEmpty) {
      final nativeDir = Directory(nativePath);
      try {
        if (!await nativeDir.exists()) {
          await nativeDir.create(recursive: true);
        }
        return nativeDir;
      } catch (_) {
        // 原生目錄不可寫入時退回系統暫存目錄。
      }
    }

    final fallback = Directory.systemTemp;
    if (!await fallback.exists()) {
      await fallback.create(recursive: true);
    }
    return fallback;
  }

  /// 串流下載 [url] 至 [saveFile]。
  ///
  /// 僅在 HTTP 200 時寫入；失敗時刪除半成品並重新拋出例外。
  static Future<void> _downloadToFile(
    String url,
    File saveFile, {
    void Function(double progress, int received, int total)? onProgress,
  }) async {
    final client = HttpClient();
    client.connectionTimeout = const Duration(seconds: 15);
    IOSink? sink;

    try {
      final request = await client.getUrl(Uri.parse(url));
      request.headers.set('User-Agent', 'AsiaLectureGrabberApp/$currentVersion');
      request.followRedirects = true;

      final response = await request.close();
      if (response.statusCode != 200) {
        await response.drain<void>();
        throw Exception('伺服器回應異常：HTTP ${response.statusCode}');
      }

      final total = response.contentLength;
      if (await saveFile.exists()) {
        await saveFile.delete();
      }
      sink = saveFile.openWrite();
      int received = 0;

      await for (final chunk in response) {
        received += chunk.length;
        sink.add(chunk);
        if (onProgress != null) {
          if (total > 0) {
            onProgress(received / total, received, total);
          } else {
            onProgress(-1.0, received, 0);
          }
        }
      }

      await sink.flush();
      await sink.close();
      sink = null;
    } catch (_) {
      if (sink != null) {
        try {
          await sink.close();
        } catch (_) {
          // 忽略關閉失敗，重點是清除半成品。
        }
      }
      await _deleteQuietly(saveFile);
      rethrow;
    } finally {
      client.close();
    }
  }

  /// 下載並解析 `.sha256` 校驗檔，回傳小寫摘要或 `null`。
  static Future<String?> _fetchSha256Digest(String url) async {
    final client = HttpClient();
    client.connectionTimeout = const Duration(seconds: 15);

    try {
      final request = await client.getUrl(Uri.parse(url));
      request.headers.set('User-Agent', 'AsiaLectureGrabberApp/$currentVersion');
      request.followRedirects = true;

      final response = await request.close();
      if (response.statusCode != 200) {
        await response.drain<void>();
        throw Exception('校驗檔下載失敗：HTTP ${response.statusCode}');
      }

      final buffer = <int>[];
      await for (final chunk in response) {
        buffer.addAll(chunk);
        // 校驗檔極小，超過 64 KB 視為異常，避免被惡意端點餵大量資料。
        if (buffer.length > 65536) {
          throw Exception('校驗檔內容過大，疑似異常回應');
        }
      }

      final text = utf8.decode(buffer, allowMalformed: true);
      return parseSha256Text(text);
    } finally {
      client.close();
    }
  }

  /// 安靜地刪除檔案，忽略不存在或權限錯誤。
  static Future<void> _deleteQuietly(File file) async {
    try {
      if (await file.exists()) {
        await file.delete();
      }
    } catch (_) {
      // 清理失敗不覆蓋原始例外。
    }
  }

  /// 將位元組清單轉為小寫十六進位字串。
  static String _toHex(List<int> bytes) {
    final buffer = StringBuffer();
    for (final b in bytes) {
      buffer.write(b.toRadixString(16).padLeft(2, '0'));
    }
    return buffer.toString();
  }
}

/// 純 Dart 的串流 SHA-256 實作（FIPS 180-4）。
///
/// 內部維護 64 位元組區塊緩衝區，[update] 可任意分塊呼叫，
/// 適合逐塊讀取大型 APK 計算摘要而不佔用大量記憶體。
class _Sha256 {
  /// 初始化雜湊值（FIPS 180-4 第 5.3.3 節）。
  final List<int> _h = <int>[
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19,
  ];

  /// 尚未滿一個區塊的暫存資料。
  final List<int> _block = List<int>.filled(64, 0);

  /// [_block] 中已填入的位元組數。
  int _blockLength = 0;

  /// 累計餵入的位元組總數。
  int _totalLength = 0;

  /// 餵入任意長度的資料。
  void update(List<int> data) {
    if (data.isEmpty) return;
    _totalLength += data.length;

    var offset = 0;
    if (_blockLength > 0) {
      final need = 64 - _blockLength;
      final take = data.length < need ? data.length : need;
      _block.setRange(_blockLength, _blockLength + take, data);
      _blockLength += take;
      offset += take;
      if (_blockLength == 64) {
        _transform(_block);
        _blockLength = 0;
      }
    }

    while (offset + 64 <= data.length) {
      _transform(data.sublist(offset, offset + 64));
      offset += 64;
    }

    final remaining = data.length - offset;
    if (remaining > 0) {
      _block.setRange(0, remaining, data, offset);
      _blockLength = remaining;
    }
  }

  /// 完成填充並回傳 32 位元組摘要。
  List<int> digest() {
    final bitLength = _totalLength * 8;

    final padding = <int>[0x80];
    final zeroCount = (56 - ((_totalLength + 1) % 64)) % 64;
    padding.addAll(List<int>.filled(zeroCount, 0));
    for (int i = 7; i >= 0; i--) {
      padding.add((bitLength >> (i * 8)) & 0xff);
    }
    update(padding);

    final out = <int>[];
    for (final word in _h) {
      out.add((word >> 24) & 0xff);
      out.add((word >> 16) & 0xff);
      out.add((word >> 8) & 0xff);
      out.add(word & 0xff);
    }
    return out;
  }

  /// 處理單一 64 位元組區塊。
  void _transform(List<int> block) {
    final w = List<int>.filled(64, 0);
    for (int i = 0; i < 16; i++) {
      final base = i * 4;
      w[i] = ((block[base] << 24) |
              (block[base + 1] << 16) |
              (block[base + 2] << 8) |
              block[base + 3]) &
          0xffffffff;
    }
    for (int i = 16; i < 64; i++) {
      final s0 = _rotr(w[i - 15], 7) ^ _rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      final s1 = _rotr(w[i - 2], 17) ^ _rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & 0xffffffff;
    }

    int a = _h[0];
    int b = _h[1];
    int c = _h[2];
    int d = _h[3];
    int e = _h[4];
    int f = _h[5];
    int g = _h[6];
    int h = _h[7];

    for (int i = 0; i < 64; i++) {
      final s1 = _rotr(e, 6) ^ _rotr(e, 11) ^ _rotr(e, 25);
      final ch = (e & f) ^ ((e ^ 0xffffffff) & g);
      final temp1 = (h + s1 + ch + UpdateService._sha256K[i] + w[i]) & 0xffffffff;
      final s0 = _rotr(a, 2) ^ _rotr(a, 13) ^ _rotr(a, 22);
      final maj = (a & b) ^ (a & c) ^ (b & c);
      final temp2 = (s0 + maj) & 0xffffffff;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & 0xffffffff;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & 0xffffffff;
    }

    _h[0] = (_h[0] + a) & 0xffffffff;
    _h[1] = (_h[1] + b) & 0xffffffff;
    _h[2] = (_h[2] + c) & 0xffffffff;
    _h[3] = (_h[3] + d) & 0xffffffff;
    _h[4] = (_h[4] + e) & 0xffffffff;
    _h[5] = (_h[5] + f) & 0xffffffff;
    _h[6] = (_h[6] + g) & 0xffffffff;
    _h[7] = (_h[7] + h) & 0xffffffff;
  }

  /// 32 位元無號右旋。
  static int _rotr(int x, int n) {
    return ((x >> n) | ((x << (32 - n)) & 0xffffffff)) & 0xffffffff;
  }
}
