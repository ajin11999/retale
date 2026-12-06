import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:graphql_flutter/graphql_flutter.dart';
import 'package:retale_pos/cache/cart_store.dart';
import 'package:retale_pos/cache/product_cache.dart';
import 'package:retale_pos/cache/quick_picker_cache.dart';
import 'package:retale_pos/config/app_config.dart';
import 'package:retale_pos/graphql/graphql_service.dart';
import 'package:retale_pos/i18n/i18n_service.dart';
import 'package:retale_pos/models/pos.dart';
import 'package:retale_pos/models/product.dart';
import 'package:retale_pos/screens/register_screen.dart';
import 'package:retale_pos/widgets/quick_picker_grid.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _endpoint = 'http://retale.test/graphql';
const _posId = 'counter-1';
const _sessionId = 'shift-1';
const _shortId = 'bolt-25';
const _longId = 'bolt-30';

const _catalog = <Map<String, dynamic>>[
  {
    '__typename': 'Product',
    'id': 'bolt',
    'name': 'Flange bolt',
    'publicDisplayName': 'Flange bolt',
    'kind': 'physical',
    'costRatioBps': null,
    'variants': [
      {
        '__typename': 'ProductVariant',
        'id': _shortId,
        'sku': 'M6-25',
        'barcode': null,
        'label': '25 mm',
        'unit': 'piece',
        'priceMinor': 500,
        'costMinor': 250,
        'totalQty': 0,
      },
      {
        '__typename': 'ProductVariant',
        'id': _longId,
        'sku': 'M6-30',
        'barcode': null,
        'label': '30 mm',
        'unit': 'piece',
        'priceMinor': 700,
        'costMinor': 350,
        'totalQty': 12,
      },
    ],
  },
];

Map<String, dynamic> _pick(String id, String label, {String? tileLabel}) => {
  '__typename': 'QuickPickItem',
  'variantId': id,
  'displayStyle': 'badge',
  'tileLabel': tileLabel,
  'variant': {
    '__typename': 'QuickPickVariant',
    'productName': 'Flange bolt',
    'label': label,
    'priceMinor': 500,
    'thumbnailUrl': null,
  },
};

Map<String, dynamic> _layout() => {
  '__typename': 'QuickPickerConfig',
  'posId': _posId,
  'groups': [
    {
      '__typename': 'QuickPickGroup',
      'key': 'workshop-bolts',
      'labelEn': 'Workshop bolts',
      'labelId': 'Baut',
      'sections': [
        {
          '__typename': 'QuickPickSection',
          'label': 'Empty heading',
          'variantIds': <String>[],
        },
        {
          '__typename': 'QuickPickSection',
          'label': 'Zinc bolts',
          'variantIds': [_shortId],
        },
      ],
      'items': [_pick(_shortId, '25 mm', tileLabel: '   ')],
    },
    {
      '__typename': 'QuickPickGroup',
      'key': 'top_daily',
      'labelEn': 'Top Daily',
      'labelId': 'Terlaris',
      'sections': <Map<String, dynamic>>[],
      'items': [
        _pick(_longId, '30 mm', tileLabel: '  Long M6  '),
        _pick(_shortId, '25 mm'),
      ],
    },
  ],
};

Future<void> _openRegister(WidgetTester tester, Size viewport) async {
  await tester.binding.setSurfaceSize(viewport);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      home: RegisterScreen(
        session: PosSession(
          id: _sessionId,
          posId: _posId,
          openingCashMinor: 0,
          openedAt: '2026-11-26T00:00:00Z',
          closedAt: null,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pressChargeShortcut(WidgetTester tester) async {
  await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
  expect(await tester.sendKeyEvent(LogicalKeyboardKey.slash), isTrue);
  await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    SharedPreferences.setMockInitialValues({'api_url': 'http://retale.test'});
    await AppConfig.instance.load();
    await ProductCache.instance.replaceAll([]);
    await I18nService.instance.init();
  });

  testWidgets('loads saved order and adds the exact SKU across both views', (
    tester,
  ) async {
    final requestedSessions = <Object?>[];
    GraphQLService.instance.rebuild(
      transport: Link.function((request, [forward]) {
        final Map<String, dynamic> data;
        if (request.variables.containsKey('posSessionId')) {
          requestedSessions.add(request.variables['posSessionId']);
          data = {'__typename': 'Query', 'posQuickPicker': _layout()};
        } else {
          data = {'__typename': 'Query', 'products': _catalog};
        }
        return Stream.value(Response(data: data, response: {'data': data}));
      }),
    );
    await _openRegister(tester, const Size(1366, 768));

    expect(requestedSessions, [_sessionId]);
    expect(find.byType(QuickPickerGrid), findsOneWidget);
    final cartRail = find.byKey(const ValueKey('register-cart-rail'));
    final railBounds = tester.getRect(cartRail);
    final cartTabs = find.descendant(
      of: cartRail,
      matching: find.byType(ListView),
    );
    final cartPane = find.byKey(const ValueKey('register-cart-pane'));
    final cartBounds = tester.getRect(cartPane);
    expect(cartBounds.top, tester.getRect(find.byType(AppBar)).bottom);
    expect(cartBounds.bottom, 768);
    expect(cartBounds.right, 1366);
    expect(cartBounds.width, closeTo(1366 / 3, 1));
    expect(railBounds.left, 0);
    expect(railBounds.top, cartBounds.top);
    expect(railBounds.bottom, cartBounds.bottom);
    expect(tester.widget<ListView>(cartTabs).scrollDirection, Axis.vertical);
    expect(
      tester.getRect(find.byType(TextField)).left,
      greaterThan(railBounds.right),
    );
    expect(
      tester.getRect(find.byType(TextField)).right,
      lessThan(cartBounds.left),
    );
    expect(
      tester.getRect(find.byType(SegmentedButton<bool>)).right,
      lessThan(cartBounds.left),
    );

    final shortTile = find.byKey(const ValueKey(_shortId));
    final longTile = find.byKey(const ValueKey(_longId));
    expect(
      find.descendant(of: longTile, matching: find.text('Long M6')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: longTile, matching: find.textContaining('30 mm')),
      findsNothing,
    );
    expect(find.text('M6-25'), findsNothing);
    expect(find.text('M6-30'), findsNothing);
    expect(
      find.descendant(
        of: shortTile,
        matching: find.text('Flange bolt · 25 mm'),
      ),
      findsOneWidget,
    );
    expect(
      tester.getTopLeft(longTile).dx,
      lessThan(tester.getTopLeft(shortTile).dx),
    );
    expect(find.text('Stock 0'), findsOneWidget);

    await tester.tap(shortTile);
    await tester.tap(shortTile);
    await tester.tap(shortTile);
    await tester.pumpAndSettle();
    expect(find.text('×3'), findsOneWidget);

    await tester.tap(find.text('List'));
    await tester.pumpAndSettle();
    expect(find.byType(QuickPickerGrid), findsNothing);
    expect(tester.getRect(cartPane), cartBounds);
    expect(tester.getRect(cartRail), railBounds);
    expect(
      find.descendant(of: cartPane, matching: find.text('1,500')),
      findsWidgets,
    );

    await tester.enterText(find.byType(TextField), 'flange 30');
    await tester.pumpAndSettle();
    expect(tester.getRect(cartPane), cartBounds);
    expect(find.widgetWithText(ListTile, 'M6-25'), findsNothing);
    await tester.tap(find.widgetWithText(ListTile, 'M6-30'));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('2,200')),
      findsOneWidget,
    );

    await tester.sendKeyEvent(LogicalKeyboardKey.f4);
    await tester.pumpAndSettle();
    expect(find.byType(QuickPickerGrid), findsOneWidget);
    expect(tester.getRect(cartPane), cartBounds);
    await tester.tap(find.text('Workshop bolts'));
    await tester.pumpAndSettle();
    final heading = find.text('Zinc bolts');
    expect(heading, findsOneWidget);
    expect(find.text('Empty heading'), findsNothing);
    expect(
      tester.getBottomLeft(heading).dy,
      lessThan(tester.getTopLeft(shortTile).dy),
    );
    expect(shortTile, findsOneWidget);
    expect(longTile, findsNothing);
    expect(find.text('Flange bolt · 25 mm'), findsWidgets);

    await tester.enterText(find.byType(TextField), 'M6-30');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(find.byType(QuickPickerGrid), findsOneWidget);

    final savedCart = await CartStore.instance.load(_posId);
    expect(savedCart?.active.toOrderItemsInput(), [
      {'variantId': _shortId, 'qty': 3},
      {'variantId': _longId, 'qty': 2},
    ]);
    savedCart?.dispose();

    final newCart = find.byTooltip('New Cart (Ctrl+;)');
    expect(
      find.descendant(of: newCart, matching: find.text('Ctrl+;')),
      findsOneWidget,
    );
    await tester.tap(find.byType(TextField));
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyEvent(LogicalKeyboardKey.semicolon);
    await tester.pumpAndSettle();
    expect(find.text('C2'), findsNothing);

    await tester.enterText(find.byType(TextField), 'M6-25');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    expect(await tester.sendKeyDownEvent(LogicalKeyboardKey.semicolon), isTrue);
    expect(
      await tester.sendKeyRepeatEvent(LogicalKeyboardKey.semicolon),
      isTrue,
    );
    await tester.sendKeyUpEvent(LogicalKeyboardKey.semicolon);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(
      tester.widget<TextField>(find.byType(TextField)).controller?.text,
      'M6-25',
    );
    expect(find.text('C3'), findsNothing);
    expect(
      tester.getCenter(find.text('C2')).dy,
      greaterThan(tester.getCenter(find.text('C1')).dy),
    );
    expect(
      find.descendant(of: cartPane, matching: find.text('Cart is empty')),
      findsOneWidget,
    );
    await _pressChargeShortcut(tester);
    expect(find.byType(AlertDialog), findsNothing);

    await tester.tap(newCart);
    await tester.pumpAndSettle();
    expect(find.text('C3'), findsOneWidget);
    await tester.tap(find.text('C1'));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('2,900')),
      findsOneWidget,
    );

    expect(find.text('Charge (Ctrl+/)'), findsOneWidget);
    final searchFocus =
        tester.widget<EditableText>(find.byType(EditableText)).focusNode;
    searchFocus.unfocus();
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.slash);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isTrue);
    expect(find.byType(AlertDialog), findsNothing);

    await _pressChargeShortcut(tester);
    expect(find.widgetWithText(AlertDialog, 'Charge'), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'Complete sale'),
          )
          .onPressed,
      isNull,
    );
    await tester.tap(find.widgetWithText(TextButton, 'Cancel'));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('2,900')),
      findsOneWidget,
    );
  });

  testWidgets('uses the cached layout offline with a compact cart', (
    tester,
  ) async {
    const cache = QuickPickerCache(endpoint: _endpoint, posId: _posId);
    final cachedLayout = _layout();
    for (final group in cachedLayout['groups'] as List<Map<String, dynamic>>) {
      group.remove('sections');
    }
    await cache.save(cachedLayout);
    expect(
      await const QuickPickerCache(endpoint: _endpoint, posId: 'other').load(),
      isNull,
    );
    await ProductCache.instance.replaceAll(
      _catalog.map(Product.fromJson).toList(),
    );
    GraphQLService.instance.rebuild(
      transport: Link.function((request, [forward]) {
        return Stream.error(const ServerException());
      }),
    );
    await _openRegister(tester, const Size(390, 720));

    expect(find.textContaining('Saved layout'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey(_shortId)));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cart (1) · Rp 500'));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsOneWidget);
    expect(find.byKey(const ValueKey('register-cart-rail')), findsOneWidget);
    expect(find.textContaining('25 mm'), findsWidgets);

    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.semicolon);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(find.text('C2'), findsOneWidget);
    expect(find.text('Cart is empty'), findsOneWidget);

    await tester.tap(find.text('C1'));
    await tester.pumpAndSettle();
    await _pressChargeShortcut(tester);
    expect(find.byType(BottomSheet), findsNothing);
    expect(find.widgetWithText(AlertDialog, 'Charge'), findsOneWidget);
  });
}
