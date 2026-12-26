import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:graphql_flutter/graphql_flutter.dart';
import 'package:retale_pos/cache/order_dump_queue.dart';
import 'package:retale_pos/cache/order_queue.dart';
import 'package:retale_pos/cache/product_cache.dart';
import 'package:retale_pos/config/app_config.dart';
import 'package:retale_pos/graphql/graphql_service.dart';
import 'package:retale_pos/graphql/operations.dart';
import 'package:retale_pos/i18n/i18n_service.dart';
import 'package:retale_pos/models/pos.dart';
import 'package:retale_pos/screens/register_screen.dart';
import 'package:retale_pos/sync/sync_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _posId = 'counter-1';
const _sessionId = 'shift-1';
final _addOrderDumpsDoc = gql(Ops.addOrderDumps);

Future<void> _openRegister(WidgetTester tester) async {
  await tester.binding.setSurfaceSize(const Size(1366, 768));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      home: RegisterScreen(
        session: PosSession(
          id: _sessionId,
          posId: _posId,
          openingCashMinor: 0,
          openedAt: '2026-12-25T00:00:00Z',
          closedAt: null,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late bool offline;
  late List<Map<String, dynamic>> submittedBatches;

  setUp(() async {
    offline = false;
    submittedBatches = [];
    SharedPreferences.setMockInitialValues({'api_url': 'http://retale.test'});
    await AppConfig.instance.load();
    await ProductCache.instance.replaceAll([]);
    await OrderQueue.instance.load();
    await OrderDumpQueue.instance.load();
    await I18nService.instance.init();
    SyncService.instance.stop();
    SyncService.instance.isAuthenticated = () => true;

    GraphQLService.instance.rebuild(
      transport: Link.function((request, [forward]) {
        if (request.operation.document == _addOrderDumpsDoc) {
          if (offline) {
            return Stream.error(
              NetworkException(
                originalException: Exception('offline'),
                message: 'offline',
                uri: Uri.parse('http://retale.test/graphql'),
              ),
            );
          }
          final input = Map<String, dynamic>.from(
            request.variables['input'] as Map,
          );
          submittedBatches.add(input);
          final entries = (input['entries'] as List<dynamic>).cast<Map>();
          final rows = [
            for (var i = 0; i < entries.length; i++)
              {
                '__typename': 'OrderDump',
                'id': 'dump-$i',
                'rawText': entries[i]['rawText'],
                'status': 'pending',
                'capturedAt': entries[i]['capturedAt'],
              },
          ];
          final data = {'__typename': 'Mutation', 'addOrderDumps': rows};
          return Stream.value(Response(data: data, response: {'data': data}));
        }

        if (request.variables.containsKey('posSessionId')) {
          final data = {
            '__typename': 'Query',
            'posQuickPicker': {
              '__typename': 'QuickPickerConfig',
              'posId': _posId,
              'groups': <Map<String, dynamic>>[],
            },
          };
          return Stream.value(Response(data: data, response: {'data': data}));
        }
        final data = {'__typename': 'Query', 'products': <Map<String, dynamic>>[]};
        return Stream.value(Response(data: data, response: {'data': data}));
      }),
    );
  });

  tearDown(() {
    SyncService.instance.stop();
  });

  testWidgets(
    'keeps topbar compact and submits multi-line Order Dump via F8 + Ctrl+Enter and Ctrl+\'',
    (tester) async {
      await _openRegister(tester);

      // Topbar remains <= 42px and includes the dedicated Order Dump icon button.
      final appBarRect = tester.getRect(find.byType(AppBar));
      expect(appBarRect.height, lessThanOrEqualTo(42));
      expect(
        find.byKey(const ValueKey('register-order-dump-button')),
        findsOneWidget,
      );

      // Focus search box first to confirm F8 still opens Order Dump cleanly.
      await tester.tap(find.byType(TextField));
      await tester.pumpAndSettle();

      await tester.sendKeyEvent(LogicalKeyboardKey.f8);
      await tester.pumpAndSettle();

      final dumpInput = find.byKey(const ValueKey('order-dump-input'));
      expect(dumpInput, findsOneWidget);

      await tester.enterText(
        dumpInput,
        'injector pcx = 5, sisa 1\n\nclutch weight kwb = 10\n',
      );
      await tester.pump();

      // Ctrl+Enter submits both non-empty lines and closes the dialog.
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();

      expect(dumpInput, findsNothing);
      expect(submittedBatches, hasLength(1));
      expect(submittedBatches.single['source'], 'pos');
      expect(submittedBatches.single['posId'], _posId);
      final entries = (submittedBatches.single['entries'] as List).cast<Map>();
      expect(entries, hasLength(2));
      expect(entries[0]['rawText'], 'injector pcx = 5, sisa 1');
      expect(entries[1]['rawText'], 'clutch weight kwb = 10');
      expect((entries[0]['clientDumpId'] as String).isNotEmpty, isTrue);
      expect((entries[0]['capturedAt'] as String).isNotEmpty, isTrue);

      // Ctrl+' also opens the Order Dump dialog without typing "'" into search.
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.quote);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('order-dump-input')), findsOneWidget);
    },
  );

  testWidgets(
    'queues Order Dump lines durably when offline, badges topbar, and flushes on reconnect',
    (tester) async {
      offline = true;
      await _openRegister(tester);

      await tester.tap(
        find.byKey(const ValueKey('register-order-dump-button')),
      );
      await tester.pumpAndSettle();

      await tester.enterText(
        find.byKey(const ValueKey('order-dump-input')),
        'brake pad supra dura = 5, habis',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('order-dump-submit')));
      await tester.pumpAndSettle();

      expect(submittedBatches, isEmpty);
      expect(OrderDumpQueue.instance.length, 1);
      final queued = OrderDumpQueue.instance.all.single;
      expect(queued.rawText, 'brake pad supra dura = 5, habis');
      expect(find.byType(Badge), findsOneWidget);

      // Simulate app restart reload from SharedPreferences, then reconnect & flush.
      await OrderDumpQueue.instance.load();
      expect(OrderDumpQueue.instance.length, 1);

      offline = false;
      await SyncService.instance.flushQueue();
      await tester.pumpAndSettle();

      expect(OrderDumpQueue.instance.isEmpty, isTrue);
      expect(submittedBatches, hasLength(1));
      final flushedEntry =
          ((submittedBatches.single['entries'] as List).single as Map);
      expect(flushedEntry['rawText'], 'brake pad supra dura = 5, habis');
      expect(flushedEntry['clientDumpId'], queued.clientDumpId);
      expect(flushedEntry['capturedAt'], queued.capturedAt);
      expect(find.byType(Badge), findsNothing);
    },
  );
}
