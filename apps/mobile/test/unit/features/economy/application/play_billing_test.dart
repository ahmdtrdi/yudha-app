import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:yudha_mobile/features/economy/application/play_billing.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.yudha.app/play_billing');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  test(
    'restores paid purchases through the API and skips pending receipts',
    () async {
      final calls = <String>[];
      final verified = <Object?>[];
      final ready = Completer<void>();
      var refreshes = 0;
      messenger.setMockMethodCallHandler(channel, (call) async {
        calls.add(call.method);
        final type = call.arguments['type'];
        if (call.method == 'owned') {
          return type == 'subs'
              ? []
              : [
                  {
                    'token': 'paid',
                    'products': ['ycoin_500'],
                    'purchased': true,
                  },
                  {
                    'token': 'pending',
                    'products': ['ycoin_500'],
                    'purchased': false,
                  },
                ];
        }
        if (call.method == 'buy') {
          expect(call.arguments['user'], 'yudha-user');
          expect(call.arguments['type'], 'subs');
          return 0;
        }
        return type == 'subs'
            ? {playProId: 'Rp39.000'}
            : {'ycoin_500': 'Rp9.000'};
      });
      final billing = PlayBilling(
        'yudha-user',
        () => 'access-token',
        () async {
          refreshes++;
        },
        client: MockClient((r) async {
          expect(r.headers['authorization'], 'Bearer access-token');
          if (r.url.path.endsWith('/verify')) {
            verified.add(jsonDecode(r.body));
            return http.Response('{"state":"active"}', 200);
          }
          return http.Response('{"enabled":true,"skinAvailable":false}', 200);
        }),
      );
      addTearDown(() {
        billing.dispose();
        messenger.setMockMethodCallHandler(channel, null);
      });
      billing.addListener(() {
        if (!ready.isCompleted && billing.canBuy(playProId)) ready.complete();
      });
      await ready.future.timeout(const Duration(seconds: 3));
      expect(verified, [
        {'token': 'paid', 'productId': 'ycoin_500'},
      ]);
      expect(refreshes, 1);
      expect(billing.prices['ycoin_500'], 'Rp9.000');
      expect(billing.message, contains('Menunggu'));
      await billing.buy(playProId);
      await billing.buy(playProId);
      expect(calls.where((c) => c == 'buy'), hasLength(1));
      expect(refreshes, 1);
    },
  );

  test(
    'the pilot never opens Play checkout for an ineligible account',
    () async {
      final ready = Completer<void>();
      final billing = PlayBilling(
        'pilot-user',
        () => 'token',
        () async {},
        client: MockClient(
          (_) async => http.Response('{"enabled":false}', 200),
        ),
      );
      addTearDown(billing.dispose);
      billing.addListener(() {
        if (!ready.isCompleted) ready.complete();
      });
      await ready.future.timeout(const Duration(seconds: 3));
      expect(billing.canBuy('ycoin_500'), isFalse);
    },
  );
}
