import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:graphql_flutter/graphql_flutter.dart';
import 'package:retale_pos/cache/product_cache.dart';
import 'package:retale_pos/config/app_config.dart';
import 'package:retale_pos/graphql/graphql_service.dart';
import 'package:retale_pos/i18n/i18n_service.dart';
import 'package:retale_pos/models/pos.dart';
import 'package:retale_pos/screens/register_screen.dart';
import 'package:retale_pos/theme/pos_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _posId = 'counter-1';
const _sessionId = 'shift-1';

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
        'id': 'bolt-25',
        'sku': 'M6-25',
        'barcode': null,
        'label': '25 mm',
        'unit': 'piece',
        'priceMinor': 500,
        'costMinor': 250,
        'totalQty': 10,
      },
      {
        '__typename': 'ProductVariant',
        'id': 'bolt-30',
        'sku': 'M6-30',
        'barcode': null,
        'label': '30 mm',
        'unit': 'piece',
        'priceMinor': 700,
        'costMinor': 350,
        'totalQty': 12,
      },
      {
        '__typename': 'ProductVariant',
        'id': 'bolt-35',
        'sku': 'M6-35',
        'barcode': null,
        'label': '35 mm',
        'unit': 'piece',
        'priceMinor': 900,
        'costMinor': 450,
        'totalQty': 8,
      },
    ],
  },
];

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
          openedAt: '2026-12-18T00:00:00Z',
          closedAt: null,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pressAltDigit(WidgetTester tester, LogicalKeyboardKey digit) async {
  await tester.sendKeyDownEvent(LogicalKeyboardKey.altLeft);
  expect(await tester.sendKeyDownEvent(digit), isTrue);
  expect(await tester.sendKeyRepeatEvent(digit), isTrue);
  await tester.sendKeyUpEvent(digit);
  await tester.sendKeyUpEvent(LogicalKeyboardKey.altLeft);
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    SharedPreferences.setMockInitialValues({'api_url': 'http://retale.test'});
    await AppConfig.instance.load();
    await ProductCache.instance.replaceAll([]);
    await I18nService.instance.init();
    GraphQLService.instance.rebuild(
      transport: Link.function((request, [forward]) {
        final Map<String, dynamic> data;
        if (request.variables.containsKey('posSessionId')) {
          data = {
            '__typename': 'Query',
            'posQuickPicker': {
              '__typename': 'QuickPickerConfig',
              'posId': _posId,
              'groups': <Map<String, dynamic>>[],
            },
          };
        } else {
          data = {'__typename': 'Query', 'products': _catalog};
        }
        return Stream.value(Response(data: data, response: {'data': data}));
      }),
    );
  });

  testWidgets('renders compact top bar, search bar, and cart footer on 12-inch laptop', (
    tester,
  ) async {
    await _openRegister(tester, const Size(1366, 768));

    final appBarRect = tester.getRect(find.byType(AppBar));
    expect(appBarRect.height, lessThanOrEqualTo(42));
    expect(find.text('Online'), findsOneWidget);

    final searchRect = tester.getRect(find.byType(TextField));
    expect(searchRect.height, lessThanOrEqualTo(40));

    final cartPane = find.byKey(const ValueKey('register-cart-pane'));
    final chargeButton = find.descendant(
      of: cartPane,
      matching: find.text('Charge (Ctrl+/)'),
    );
    final returnButton = find.descendant(
      of: cartPane,
      matching: find.text('Return'),
    );
    expect(
      tester.getCenter(chargeButton).dy,
      closeTo(tester.getCenter(returnButton).dy, 2),
    );
  });

  testWidgets('picks top 1-9 search results with Alt+1..9 and Enter/Down then 1..9', (
    tester,
  ) async {
    await _openRegister(tester, const Size(1366, 768));

    final searchField = find.byType(TextField);
    final cartPane = find.byKey(const ValueKey('register-cart-pane'));

    // Search for "flange" — shows 3 results badged 1, 2, 3.
    await tester.enterText(searchField, 'flange');
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pumpAndSettle();

    expect(find.widgetWithText(ListTile, 'M6-25'), findsOneWidget);
    expect(find.widgetWithText(ListTile, 'M6-30'), findsOneWidget);
    expect(find.widgetWithText(ListTile, 'M6-35'), findsOneWidget);

    // Alt+2 while search stays focused adds result #2 once (ignores repeat) and
    // keeps the search results open.
    await _pressAltDigit(tester, LogicalKeyboardKey.digit2);
    expect(
      tester.widget<TextField>(searchField).controller?.text,
      'flange',
    );
    expect(
      find.descendant(of: cartPane, matching: find.text('700')),
      findsWidgets,
    );

    // Submitting a non-exact search with Enter exits the text field so plain
    // 1..9 picks directly without modifiers.
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    final searchFocus =
        tester.widget<EditableText>(find.byType(EditableText)).focusNode;
    expect(searchFocus.hasFocus, isFalse);

    // Plain "3" adds result #3 (900) and keeps the search list open -> 1,600.
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.digit3), isTrue);
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('1,600')),
      findsOneWidget,
    );
    expect(
      tester.widget<TextField>(searchField).controller?.text,
      'flange',
    );

    // Pressing "/" focuses the search box again with text selected.
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.slash), isTrue);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isTrue);

    // Pressing Down immediately after editing flushes pending debounce and
    // enters list-pick mode; Enter adds the highlighted first item (500) -> 2,100.
    await tester.enterText(searchField, 'bolt');
    await tester.pump();
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown), isTrue);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isFalse);

    expect(await tester.sendKeyEvent(LogicalKeyboardKey.enter), isTrue);
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('2,100')),
      findsOneWidget,
    );

    // ArrowDown moves to item #2 (700) without losing list-pick focus; Enter
    // adds it -> 2,800.
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown), isTrue);
    await tester.pumpAndSettle();
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.enter), isTrue);
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: cartPane, matching: find.text('2,800')),
      findsOneWidget,
    );

    // ArrowUp moves back to row 0, then a second ArrowUp returns focus to search.
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp), isTrue);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isFalse);

    expect(await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp), isTrue);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isTrue);

    // Pressing Down even with cursor at index 0 enters list-pick mode.
    tester.widget<TextField>(searchField).controller!.selection =
        const TextSelection.collapsed(offset: 0);
    await tester.pump();
    expect(await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown), isTrue);
    await tester.pumpAndSettle();
    expect(searchFocus.hasFocus, isFalse);
  });

  testWidgets('applies unified shadowless outlined style to quick picker, cart rail, and cart buttons', (
    tester,
  ) async {
    GraphQLService.instance.rebuild(
      transport: Link.function((request, [forward]) {
        final Map<String, dynamic> data;
        if (request.variables.containsKey('posSessionId')) {
          data = {
            '__typename': 'Query',
            'posQuickPicker': {
              '__typename': 'QuickPickerConfig',
              'posId': _posId,
              'groups': [
                {
                  '__typename': 'QuickPickGroup',
                  'key': 'top_daily',
                  'labelEn': 'Top Daily',
                  'labelId': 'Terlaris',
                  'sections': <Map<String, dynamic>>[],
                  'items': [
                    {
                      '__typename': 'QuickPickItem',
                      'variantId': 'bolt-25',
                      'displayStyle': 'badge',
                      'tileLabel': null,
                      'variant': {
                        '__typename': 'QuickPickVariant',
                        'productName': 'Flange bolt',
                        'label': '25 mm',
                        'priceMinor': 500,
                        'thumbnailUrl': null,
                      },
                    },
                  ],
                },
              ],
            },
          };
        } else {
          data = {'__typename': 'Query', 'products': _catalog};
        }
        return Stream.value(Response(data: data, response: {'data': data}));
      }),
    );

    final theme = PosTheme.light();
    expect(theme.cardTheme.elevation, 0);
    expect(theme.appBarTheme.elevation, 0);

    await tester.binding.setSurfaceSize(const Size(1366, 768));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: theme,
        home: RegisterScreen(
          session: PosSession(
            id: _sessionId,
            posId: _posId,
            openingCashMinor: 0,
            openedAt: '2026-12-29T00:00:00Z',
            closedAt: null,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // Quick picker card: compact, shadowless, outlined with shared radius.
    final tileFinder = find.byKey(const ValueKey('bolt-25'));
    expect(tileFinder, findsOneWidget);
    expect(tester.getRect(tileFinder).height, lessThanOrEqualTo(92));
    final card = tester.widget<Card>(
      find.descendant(of: tileFinder, matching: find.byType(Card)),
    );
    expect(card.elevation, 0);
    expect(card.shadowColor, Colors.transparent);
    final cardShape = card.shape as RoundedRectangleBorder;
    expect(cardShape.borderRadius, PosTheme.borderRadius);
    expect(cardShape.side, isNot(BorderSide.none));

    // Side cart rail: outlined cart tab + outlined New Cart button.
    final cartRail = find.byKey(const ValueKey('register-cart-rail'));
    final c1Material = tester.widget<Material>(
      find.ancestor(
        of: find.descendant(of: cartRail, matching: find.text('C1')),
        matching: find.byType(Material),
      ).first,
    );
    final c1Shape = c1Material.shape as RoundedRectangleBorder;
    expect(c1Shape.borderRadius, PosTheme.borderRadius);
    expect(c1Shape.side, isNot(BorderSide.none));

    final newCartButton = tester.widget<OutlinedButton>(
      find.descendant(of: cartRail, matching: find.byType(OutlinedButton)),
    );
    final newCartShape =
        newCartButton.style?.shape?.resolve({}) as RoundedRectangleBorder;
    expect(newCartShape.borderRadius, PosTheme.borderRadius);

    // Cart buttons: flat and unified corner radius.
    final cartPane = find.byKey(const ValueKey('register-cart-pane'));
    final chargeWidget = tester.widget<ButtonStyleButton>(
      find.ancestor(
        of: find.descendant(
          of: cartPane,
          matching: find.text('Charge (Ctrl+/)'),
        ),
        matching: find.byWidgetPredicate((w) => w is ButtonStyleButton),
      ).first,
    );
    final returnWidget = tester.widget<ButtonStyleButton>(
      find.ancestor(
        of: find.descendant(of: cartPane, matching: find.text('Return')),
        matching: find.byWidgetPredicate((w) => w is ButtonStyleButton),
      ).first,
    );
    expect(chargeWidget.style?.elevation?.resolve({}), 0);
    expect(
      (chargeWidget.style?.shape?.resolve({}) as RoundedRectangleBorder)
          .borderRadius,
      PosTheme.borderRadius,
    );
    expect(returnWidget.style?.elevation?.resolve({}), 0);
    expect(
      (returnWidget.style?.shape?.resolve({}) as RoundedRectangleBorder)
          .borderRadius,
      PosTheme.borderRadius,
    );
  });
}
