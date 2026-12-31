import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:yudha_mobile/app/config/app_config.dart';
import 'package:yudha_mobile/features/auth/application/auth_providers.dart';
import 'package:yudha_mobile/features/economy/application/game_economy_providers.dart';
import 'package:yudha_mobile/features/economy/data/game_economy_catalog.dart';

const playProId = 'yudha_pro_monthly';
const _channel = MethodChannel('com.yudha.app/play_billing');
final playBuild =
    !kIsWeb &&
    defaultTargetPlatform == TargetPlatform.android &&
    const bool.fromEnvironment('YUDHA_GOOGLE_PLAY_BILLING');
final playBillingProvider = ChangeNotifierProvider<PlayBilling>((ref) {
  final user = playBuild
      ? ref.watch(authProvider.select((s) => s.session?.user.id))
      : null;
  return PlayBilling(
    user,
    () => ref.read(authAccessTokenProvider),
    () => ref.read(gameEconomyProvider.notifier).refresh(),
  );
});

class PlayBilling extends ChangeNotifier {
  PlayBilling(
    this.user,
    this.accessToken,
    this.refreshEconomy, {
    http.Client? client,
  }) : _client = client ?? http.Client() {
    if (user != null) {
      _channel.setMethodCallHandler(_updated);
      scheduleMicrotask(sync);
    }
  }

  final String? user;
  final String? Function() accessToken;
  final Future<void> Function() refreshEconomy;
  final http.Client _client;
  final _verifying = <String>{};
  final prices = <String, String>{};
  bool enabled = false;
  bool skinAvailable = false;
  bool _disposed = false;
  bool _syncing = false;
  String? buying;
  String? message;

  bool canBuy(String id) => enabled && prices.containsKey(id) && buying == null;
  void _emit() {
    if (!_disposed) notifyListeners();
  }

  Future<Map<String, dynamic>> _request(
    String path, [
    Map<String, dynamic>? body,
  ]) async {
    if (_disposed) throw StateError('Session unavailable');
    final token = accessToken();
    if (token == null) throw StateError('Session unavailable');
    final url = Uri.parse('${AppConfig.apiBaseUrl}/billing/google-play$path');
    final headers = {
      'authorization': 'Bearer $token',
      'content-type': 'application/json',
    };
    final response =
        await (body == null
                ? _client.get(url, headers: headers)
                : _client.post(url, headers: headers, body: jsonEncode(body)))
            .timeout(const Duration(seconds: 15));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw StateError('Request failed');
    }
    return jsonDecode(response.body) as Map<String, dynamic>;
  }

  Future<void> sync() async {
    if (_syncing || user == null || _disposed) return;
    _syncing = true;
    enabled = false;
    prices.clear();
    try {
      final config = await _request('');
      if (_disposed) return;
      enabled = config['enabled'] == true;
      skinAvailable = config['skinAvailable'] == true;
      if (!enabled) {
        message = 'Checkout belum diaktifkan untuk akun YUDHA ini.';
        return;
      }
      for (final type in ['inapp', 'subs']) {
        try {
          await _syncType(type);
        } catch (_) {
          message = 'Sebagian produk belum dapat disinkronkan. Coba lagi.';
        }
        if (_disposed) return;
      }
      if (prices.isEmpty) message = 'Produk belum tersedia di Google Play.';
    } catch (_) {
      message =
          'Sinkronisasi Google Play tertunda. Ketuk Sinkronkan untuk mencoba lagi.';
    } finally {
      _syncing = false;
      _emit();
    }
  }

  Future<void> _syncType(String type) async {
    final ids = type == 'subs'
        ? [playProId]
        : GameEconomyCatalog.topUpPackages
              .where((p) => !p.isBetaCredit)
              .map((p) => p.playId)
              .toList();
    // Recover purchases independently of storefront availability.
    final owned = await _channel.invokeListMethod<dynamic>('owned', {
      'type': type,
    });
    await _deliver(owned ?? []);
    if (_disposed) return;
    final found = await _channel.invokeMapMethod<String, String>('prices', {
      'ids': ids,
      'type': type,
    });
    if (found != null) prices.addAll(found);
  }

  Future<void> buy(String id) async {
    if (!canBuy(id)) return;
    buying = id;
    message = null;
    _emit();
    try {
      final code = await _channel.invokeMethod<int>('buy', {
        'type': id == playProId ? 'subs' : 'inapp',
        'ids': [id],
        'user': user,
      });
      if (code == 0) return; // Play delivers the final result asynchronously.
      buying = null;
      if (code == 7) {
        await sync();
        return;
      } // Already owned.
      message = 'Checkout Google Play belum dapat dibuka.';
    } catch (_) {
      buying = null;
      message = 'Checkout Google Play belum tersedia.';
    } finally {
      _emit();
    }
  }

  Future<void> _updated(MethodCall call) async {
    if (_disposed || call.method != 'updated') return;
    final data = call.arguments as Map;
    buying = null;
    if (data['code'] == 0) {
      await _deliver(data['purchases'] as List? ?? []);
    } else {
      message = data['code'] == 1
          ? 'Pembelian dibatalkan.'
          : 'Pembelian belum selesai. Sinkronkan untuk mengecek status.';
    }
    _emit();
  }

  Future<void> _deliver(List<dynamic> purchases) async {
    for (final item in purchases.whereType<Map>()) {
      if (_disposed) return;
      final token = item['token'];
      final ids = item['products'];
      if (token is! String ||
          ids is! List ||
          ids.length != 1 ||
          !_verifying.add(token)) {
        continue;
      }
      if (ids.single == buying) buying = null;
      try {
        if (item['purchased'] != true) {
          message = 'Menunggu penyelesaian pembayaran di Google Play.';
          continue;
        }
        final result = await _request('/verify', {
          'token': token,
          'productId': ids.single,
        });
        if (_disposed) return;
        await refreshEconomy();
        if (_disposed) return;
        if (ids.single == playProId) {
          skinAvailable = (await _request(''))['skinAvailable'] == true;
        }
        message = switch (result['state']) {
          'active' =>
            ids.single == playProId
                ? 'Langganan Pro tersinkron.'
                : 'Saldo Y-Coin tersinkron.',
          'pending' => 'Pembayaran masih diproses.',
          _ => 'Status pembelian diperbarui.',
        };
      } catch (_) {
        message =
            'Verifikasi belum selesai. Masuk dengan akun pembeli lalu ketuk Sinkronkan.';
      } finally {
        _verifying.remove(token);
      }
    }
    _emit();
  }

  Future<void> claimSkin(String id) async {
    try {
      await _request('/skin', {'skinId': id});
      if (_disposed) return;
      skinAvailable = false;
      await refreshEconomy();
      message = 'Skin Pro ditambahkan ke koleksi.';
    } catch (_) {
      message = 'Skin belum dapat diklaim. Sinkronkan lalu coba lagi.';
    }
    _emit();
  }

  Future<void> manageSubscription() async {
    try {
      await _channel.invokeMethod<void>('manage');
    } catch (_) {
      message =
          'Buka Play Store, pilih Pembayaran dan langganan, lalu Langganan.';
      _emit();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    if (user != null) _channel.setMethodCallHandler(null);
    _client.close();
    super.dispose();
  }
}
