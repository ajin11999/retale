import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:graphql_flutter/graphql_flutter.dart';
import 'package:retale_pos/auth/auth_service.dart';
import 'package:retale_pos/auth/token_store.dart';
import 'package:retale_pos/cache/order_queue.dart';
import 'package:retale_pos/cache/product_cache.dart';
import 'package:retale_pos/config/app_config.dart';
import 'package:retale_pos/graphql/graphql_service.dart';
import 'package:retale_pos/graphql/operations.dart';
import 'package:retale_pos/i18n/i18n_service.dart';
import 'package:retale_pos/models/pos.dart';
import 'package:retale_pos/models/user.dart';
import 'package:retale_pos/screens/login_screen.dart';
import 'package:retale_pos/screens/register_screen.dart';
import 'package:retale_pos/sync/sync_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

final _loginDoc = gql(Ops.login);
final _logoutDoc = gql(Ops.logout);
final _refreshDoc = gql(Ops.refreshToken);
final _createOrderDoc = gql(Ops.createPosOrder);

/// Builds a structurally valid JWT whose `exp` is [offset] from now.
String _fakeJwt(Duration offset) {
  String encode(Map<String, dynamic> map) =>
      base64Url.encode(utf8.encode(jsonEncode(map))).replaceAll('=', '');
  final exp = DateTime.now().add(offset).millisecondsSinceEpoch ~/ 1000;
  return '${encode({'alg': 'HS512', 'typ': 'JWT'})}.'
      '${encode({'sub': 'u_1', 'exp': exp})}.sig';
}

QueuedOrder _order(
  String id, {
  String sessionId = 'sess_1',
  num totalMinor = 15000,
}) => QueuedOrder(
  localId: id,
  posSessionId: sessionId,
  customerId: null,
  items: [
    {'variantId': 'var_1', 'qty': 1},
  ],
  payments: [
    {'method': 'cash', 'amountMinor': totalMinor},
  ],
  createdAt: '2026-12-14T08:00:00.000Z',
  totalMinor: totalMinor,
);

Map<String, dynamic> _authPayload({
  String? access,
  String refresh = 'sess.secret-fresh',
}) => {
  '__typename': 'AuthPayload',
  'accessToken': access ?? _fakeJwt(const Duration(hours: 1)),
  'refreshToken': refresh,
  'refreshExpiresAt': '2027-01-14T00:00:00Z',
  'user': {
    '__typename': 'User',
    'id': 'u_1',
    'username': 'cashier',
    'name': 'Cashier',
    'isRoot': false,
  },
};

Future<void> _signInLocally({
  String? accessToken,
  String refreshToken = 'sess.secret-1',
}) async {
  await TokenStore.instance.save(
    access: accessToken ?? _fakeJwt(const Duration(hours: 1)),
    refresh: refreshToken,
    refreshExp: '2027-01-14T00:00:00Z',
    authUser: AppUser(
      id: 'u_1',
      username: 'cashier',
      name: 'Cashier',
      isRoot: false,
    ),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    FlutterSecureStorage.setMockInitialValues({});
    SharedPreferences.setMockInitialValues({'api_url': 'http://retale.test'});
    await AppConfig.instance.load();
    await TokenStore.instance.clear();
    await OrderQueue.instance.load();
    await ProductCache.instance.replaceAll([]);
    await I18nService.instance.init();

    SyncService.instance.stop();
    SyncService.instance.isAuthenticated =
        () => AuthService.instance.isAuthenticated;
    SyncService.instance.onUnauthenticated =
        () => AuthService.instance.refresh();
    AuthService.instance.onSessionExpired = null;
    GraphQLService.instance.tokenProvider = AuthService.instance.bearerToken;
  });

  tearDown(() async {
    SyncService.instance.stop();
    AuthService.instance.onSessionExpired = null;
    await TokenStore.instance.clear();
  });

  group('OrderQueue durability', () {
    test('loads legacy entries without error metadata', () async {
      SharedPreferences.setMockInitialValues({
        'order_queue': jsonEncode([
          {
            'localId': 'legacy-1',
            'posSessionId': 'sess_1',
            'customerId': null,
            'items': [
              {'variantId': 'v1', 'qty': 2},
            ],
            'payments': [
              {'method': 'cash', 'amountMinor': 5000},
            ],
            'createdAt': '2026-06-30T10:00:00Z',
            'totalMinor': 5000,
          },
        ]),
      });

      await OrderQueue.instance.load();
      expect(OrderQueue.instance.length, 1);
      expect(OrderQueue.instance.all.first.localId, 'legacy-1');
      expect(OrderQueue.instance.all.first.hasError, isFalse);
      expect(OrderQueue.instance.all.first.attempts, 0);
    });

    test(
      'preserves valid queued orders and backs up raw data if one entry is malformed',
      () async {
        final raw = jsonEncode([
          _order('good-1').toJson(),
          {'broken': true},
          _order('good-2').toJson(),
        ]);
        SharedPreferences.setMockInitialValues({'order_queue': raw});

        await OrderQueue.instance.load();
        expect(
          OrderQueue.instance.all.map((o) => o.localId).toList(),
          ['good-1', 'good-2'],
        );

        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getString('order_queue_corrupt_backup'), raw);
      },
    );

    test(
      'serializes concurrent enqueue and remove without losing newly queued sales',
      () async {
        await OrderQueue.instance.enqueue(_order('ord-1'));
        await OrderQueue.instance.enqueue(_order('ord-2'));

        await Future.wait([
          OrderQueue.instance.remove(_order('ord-1')),
          OrderQueue.instance.enqueue(_order('ord-3')),
        ]);

        await OrderQueue.instance.load();
        expect(
          OrderQueue.instance.all.map((o) => o.localId).toList(),
          ['ord-2', 'ord-3'],
        );
      },
    );
  });

  group('SyncService never wipes queued offline sales', () {
    test(
      'does not flush or start retries while logged out, keeping all queued orders',
      () async {
        await OrderQueue.instance.enqueue(_order('ord-1'));
        await OrderQueue.instance.enqueue(_order('ord-2'));

        var networkCalls = 0;
        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            networkCalls++;
            return Stream.value(
              Response(
                response: const {},
                errors: const [
                  GraphQLError(
                    message: 'Authentication required',
                    extensions: {'code': 'UNAUTHENTICATED'},
                  ),
                ],
              ),
            );
          }),
        );

        SyncService.instance.start();
        expect(SyncService.instance.isRetryTimerActive, isFalse);

        final flushed = await SyncService.instance.flushQueue();
        expect(flushed, 0);
        expect(networkCalls, 0);
        expect(OrderQueue.instance.length, 2);

        await OrderQueue.instance.load();
        expect(
          OrderQueue.instance.all.map((o) => o.localId).toList(),
          ['ord-1', 'ord-2'],
        );
      },
    );

    test(
      'manual logout stops retries, preserves queued orders, and re-login flushes them',
      () async {
        await _signInLocally();

        var allowOrderSuccess = false;
        final submittedIds = <String>[];

        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            final doc = request.operation.document;
            if (doc == _logoutDoc) {
              return Stream.value(
                const Response(
                  data: {'__typename': 'Mutation', 'logout': true},
                  response: {'data': {'logout': true}},
                ),
              );
            }
            if (doc == _loginDoc) {
              final data = {
                '__typename': 'Mutation',
                'login': {
                  '__typename': 'LoginResult',
                  'requiresTwoFactor': false,
                  'challengeToken': null,
                  'auth': _authPayload(),
                },
              };
              return Stream.value(Response(data: data, response: {'data': data}));
            }
            if (doc == _createOrderDoc) {
              if (!allowOrderSuccess) {
                return Stream.error(const ServerException());
              }
              final clientId = request.variables['clientOrderId'] as String;
              submittedIds.add(clientId);
              final data = {
                '__typename': 'Mutation',
                'createPosOrder': {
                  '__typename': 'Order',
                  'id': 'srv_$clientId',
                  'displayNumber': 'POS-001',
                  'status': 'closed',
                  'totalMinor': 15000,
                  'closedAt': '2026-12-14T08:05:00Z',
                },
              };
              return Stream.value(Response(data: data, response: {'data': data}));
            }
            return Stream.error(const ServerException());
          }),
        );

        // Ring two sales while offline -> both are queued and retry timer starts.
        final r1 = await SyncService.instance.submitOrder(
          posSessionId: 'sess_1',
          items: [
            {'variantId': 'var_1', 'qty': 1},
          ],
          payments: [
            {'method': 'cash', 'amountMinor': 15000},
          ],
          totalMinor: 15000,
          clientOrderId: 'offline-1',
        );
        final r2 = await SyncService.instance.submitOrder(
          posSessionId: 'sess_1',
          items: [
            {'variantId': 'var_1', 'qty': 2},
          ],
          payments: [
            {'method': 'cash', 'amountMinor': 30000},
          ],
          totalMinor: 30000,
          clientOrderId: 'offline-2',
        );
        expect(r1.status, SubmitStatus.queued);
        expect(r2.status, SubmitStatus.queued);
        expect(SyncService.instance.isRetryTimerActive, isTrue);

        // Log out while orders are still queued.
        await AuthService.instance.logout();
        expect(AuthService.instance.isAuthenticated, isFalse);
        expect(SyncService.instance.isRetryTimerActive, isFalse);
        expect(OrderQueue.instance.length, 2);

        // Even if flushQueue is invoked while logged out, orders stay intact.
        expect(await SyncService.instance.flushQueue(), 0);
        expect(OrderQueue.instance.length, 2);

        // Server is reachable again; cashier logs back in -> auto-flush drains both.
        allowOrderSuccess = true;
        await AuthService.instance.login('cashier', 'secret');
        await Future<void>.delayed(const Duration(milliseconds: 50));

        expect(submittedIds, ['offline-1', 'offline-2']);
        expect(OrderQueue.instance.isEmpty, isTrue);
      },
    );

    test(
      'accidental logout via SESSION_INVALID stops retries and preserves every queued sale',
      () async {
        // Expired access token forces refresh on next GraphQL request.
        await _signInLocally(
          accessToken: _fakeJwt(const Duration(minutes: -10)),
          refreshToken: 'sess.revoked',
        );
        await OrderQueue.instance.enqueue(_order('offline-a'));
        await OrderQueue.instance.enqueue(_order('offline-b'));
        SyncService.instance.start();
        expect(SyncService.instance.isRetryTimerActive, isTrue);

        var expiredCalled = false;
        AuthService.instance.onSessionExpired = () => expiredCalled = true;

        var createPosOrderCalls = 0;
        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            final doc = request.operation.document;
            if (doc == _refreshDoc) {
              return Stream.value(
                const Response(
                  response: {},
                  errors: [
                    GraphQLError(
                      message: 'Session invalid',
                      extensions: {'code': 'SESSION_INVALID'},
                    ),
                  ],
                ),
              );
            }
            if (doc == _createOrderDoc) {
              createPosOrderCalls++;
              return Stream.value(
                const Response(
                  response: {},
                  errors: [
                    GraphQLError(
                      message: 'Authentication required',
                      extensions: {'code': 'UNAUTHENTICATED'},
                    ),
                  ],
                ),
              );
            }
            return Stream.error(const ServerException());
          }),
        );

        // First flush hits expired access token -> refresh -> SESSION_INVALID.
        expect(await SyncService.instance.flushQueue(), 0);
        expect(expiredCalled, isTrue);
        expect(AuthService.instance.isAuthenticated, isFalse);
        expect(SyncService.instance.isRetryTimerActive, isFalse);
        expect(OrderQueue.instance.length, 2);

        // A subsequent flush while logged out must do nothing and erase nothing.
        expect(await SyncService.instance.flushQueue(), 0);
        expect(createPosOrderCalls, 0);
        expect(OrderQueue.instance.length, 2);

        // Persisted storage still holds both sales.
        await OrderQueue.instance.load();
        expect(
          OrderQueue.instance.all.map((o) => o.localId).toList(),
          ['offline-a', 'offline-b'],
        );
      },
    );

    test(
      'UNAUTHENTICATED response from server never drops queued orders and attempts refresh once',
      () async {
        await _signInLocally();
        await OrderQueue.instance.enqueue(_order('skew-1'));
        await OrderQueue.instance.enqueue(_order('skew-2'));

        var refreshAttempts = 0;
        SyncService.instance.onUnauthenticated = () async {
          refreshAttempts++;
        };

        var createCalls = 0;
        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            createCalls++;
            return Stream.value(
              const Response(
                response: {},
                errors: [
                  GraphQLError(
                    message: 'Authentication required',
                    extensions: {'code': 'UNAUTHENTICATED'},
                  ),
                ],
              ),
            );
          }),
        );

        expect(await SyncService.instance.flushQueue(), 0);
        expect(createCalls, 1); // broke out on first UNAUTHENTICATED
        expect(refreshAttempts, 1);
        expect(OrderQueue.instance.length, 2);
        expect(OrderQueue.instance.failedCount, 0);
      },
    );

    test(
      'FORBIDDEN response never drops queued orders and records error for visibility',
      () async {
        await _signInLocally();
        await OrderQueue.instance.enqueue(_order('perm-1'));
        await OrderQueue.instance.enqueue(_order('perm-2'));

        var createCalls = 0;
        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            createCalls++;
            return Stream.value(
              const Response(
                response: {},
                errors: [
                  GraphQLError(
                    message: 'Missing permission: order.create_pos',
                    extensions: {'code': 'FORBIDDEN'},
                  ),
                ],
              ),
            );
          }),
        );

        expect(await SyncService.instance.flushQueue(), 0);
        expect(createCalls, 1);
        expect(OrderQueue.instance.length, 2);
        expect(OrderQueue.instance.all.first.lastErrorCode, 'FORBIDDEN');
        expect(
          OrderQueue.instance.all.first.lastError,
          contains('order.create_pos'),
        );
      },
    );

    test(
      'server rejection (e.g. SESSION_CLOSED) preserves rejected order while still flushing valid orders',
      () async {
        await _signInLocally();
        await OrderQueue.instance.enqueue(
          _order('closed-shift-order', sessionId: 'sess_closed'),
        );
        await OrderQueue.instance.enqueue(
          _order('open-shift-order', sessionId: 'sess_open'),
        );

        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            final sessionId = request.variables['posSessionId'] as String?;
            if (sessionId == 'sess_closed') {
              return Stream.value(
                const Response(
                  response: {},
                  errors: [
                    GraphQLError(
                      message: 'POS session is already closed',
                      extensions: {'code': 'SESSION_CLOSED'},
                    ),
                  ],
                ),
              );
            }
            final data = {
              '__typename': 'Mutation',
              'createPosOrder': {
                '__typename': 'Order',
                'id': 'srv_open',
                'displayNumber': 'POS-099',
                'status': 'closed',
                'totalMinor': 15000,
                'closedAt': '2026-12-14T08:10:00Z',
              },
            };
            return Stream.value(Response(data: data, response: {'data': data}));
          }),
        );

        final flushed = await SyncService.instance.flushQueue();
        expect(flushed, 1);

        // Valid order flushed; rejected order is STILL saved with error details.
        expect(OrderQueue.instance.length, 1);
        final remaining = OrderQueue.instance.all.single;
        expect(remaining.localId, 'closed-shift-order');
        expect(remaining.lastErrorCode, 'SESSION_CLOSED');
        expect(remaining.lastError, contains('closed'));

        // Survives reload from SharedPreferences.
        await OrderQueue.instance.load();
        expect(OrderQueue.instance.length, 1);
        expect(OrderQueue.instance.all.single.localId, 'closed-shift-order');
        expect(OrderQueue.instance.all.single.lastErrorCode, 'SESSION_CLOSED');
      },
    );

    test(
      'logout mid-flush stops before submitting remaining queued orders',
      () async {
        await _signInLocally();
        await OrderQueue.instance.enqueue(_order('mid-1'));
        await OrderQueue.instance.enqueue(_order('mid-2'));

        final submitted = <String>[];
        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            final doc = request.operation.document;
            if (doc == _logoutDoc) {
              return Stream.value(
                const Response(
                  data: {'__typename': 'Mutation', 'logout': true},
                  response: {'data': {'logout': true}},
                ),
              );
            }
            final id = request.variables['clientOrderId'] as String;
            submitted.add(id);
            // Simulate user logging out while order 1 is completing.
            return Stream.fromFuture(
              AuthService.instance.logout().then(
                (_) => Response(
                  data: {
                    '__typename': 'Mutation',
                    'createPosOrder': {
                      '__typename': 'Order',
                      'id': 'srv_$id',
                      'displayNumber': 'POS-010',
                      'status': 'closed',
                      'totalMinor': 15000,
                      'closedAt': '2026-12-14T08:15:00Z',
                    },
                  },
                  response: const {},
                ),
              ),
            );
          }),
        );

        final flushed = await SyncService.instance.flushQueue();
        expect(flushed, 1);
        expect(submitted, ['mid-1']);
        expect(OrderQueue.instance.length, 1);
        expect(OrderQueue.instance.all.single.localId, 'mid-2');
        expect(SyncService.instance.isRetryTimerActive, isFalse);
      },
    );
  });

  group('Offline queue UI safeguards', () {
    testWidgets('LoginScreen shows saved offline sales banner when queue is non-empty', (
      tester,
    ) async {
      await OrderQueue.instance.enqueue(_order('banner-1'));
      await OrderQueue.instance.enqueue(_order('banner-2'));

      await tester.pumpWidget(const MaterialApp(home: LoginScreen()));
      await tester.pumpAndSettle();

      expect(
        find.text(
          '2 offline sale(s) saved on this device — log in to sync.',
        ),
        findsOneWidget,
      );
    });

    testWidgets(
      'RegisterScreen confirms logout with pending sales warning and keeps queued orders on confirm',
      (tester) async {
        await _signInLocally();
        await OrderQueue.instance.enqueue(_order('ui-1', totalMinor: 25000));

        GraphQLService.instance.rebuild(
          transport: Link.function((request, [forward]) {
            final doc = request.operation.document;
            if (doc == _logoutDoc) {
              return Stream.value(
                const Response(
                  data: {'__typename': 'Mutation', 'logout': true},
                  response: {'data': {'logout': true}},
                ),
              );
            }
            // Keep register offline so the queued order remains pending.
            return Stream.error(const ServerException());
          }),
        );

        await tester.binding.setSurfaceSize(const Size(1280, 800));
        addTearDown(() => tester.binding.setSurfaceSize(null));

        await tester.pumpWidget(
          MaterialApp(
            home: RegisterScreen(
              session: PosSession(
                id: 'sess_1',
                posId: 'pos_1',
                openingCashMinor: 0,
                openedAt: '2026-12-14T07:00:00Z',
                closedAt: null,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Tapping the status bar opens the read-only queued sales dialog.
        await tester.tap(find.textContaining('1 queued'));
        await tester.pumpAndSettle();
        expect(find.text('Queued offline sales (1)'), findsOneWidget);
        expect(find.text('Retry sync'), findsOneWidget);
        expect(find.text('Delete'), findsNothing);
        await tester.tap(find.text('Close'));
        await tester.pumpAndSettle();

        // Open popup menu -> Log out shows confirmation mentioning queued sales.
        await tester.tap(find.byType(PopupMenuButton<String>).last);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Log out'));
        await tester.pumpAndSettle();

        expect(find.text('Log out?'), findsOneWidget);
        expect(
          find.textContaining('1 unsynced offline sale(s)'),
          findsOneWidget,
        );

        // Cancel keeps the user signed in.
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();
        expect(AuthService.instance.isAuthenticated, isTrue);
        expect(OrderQueue.instance.length, 1);

        // Confirm logs out, stops retries, navigates to LoginScreen with banner,
        // and preserves the queued sale.
        await tester.tap(find.byType(PopupMenuButton<String>).last);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Log out'));
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Log out'));
        await tester.pumpAndSettle();

        expect(AuthService.instance.isAuthenticated, isFalse);
        expect(SyncService.instance.isRetryTimerActive, isFalse);
        expect(OrderQueue.instance.length, 1);
        expect(
          find.text(
            '1 offline sale(s) saved on this device — log in to sync.',
          ),
          findsOneWidget,
        );
      },
    );
  });
}
