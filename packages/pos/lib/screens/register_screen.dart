import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../auth/auth_service.dart';
import '../cache/cart_store.dart';
import '../cache/product_cache.dart';
import '../cache/quick_picker_cache.dart';
import '../cache/session_store.dart';
import '../config/app_config.dart';
import '../graphql/graphql_service.dart';
import '../graphql/operations.dart';
import '../i18n/i18n_service.dart';
import '../models/cart.dart';
import '../models/customer.dart';
import '../models/money.dart';
import '../models/pos.dart';
import '../models/product.dart';
import '../models/quick_picker.dart';
import '../receipt/receipt.dart';
import '../receipt/receipt_service.dart';
import '../receipt/send_receipt_dialog.dart';
import '../sync/connectivity.dart';
import '../sync/sync_service.dart';
import '../theme/pos_theme.dart';
import '../widgets/common.dart';
import '../widgets/language_selector_button.dart';
import '../widgets/order_dump_dialog.dart';
import '../widgets/quick_picker_grid.dart';
import 'order_history_screen.dart';
import 'router_screen.dart';

const _newCartShortcut = SingleActivator(
  LogicalKeyboardKey.semicolon,
  control: true,
);
const _chargeShortcut = SingleActivator(
  LogicalKeyboardKey.slash,
  control: true,
);
const _orderDumpShortcut = SingleActivator(
  LogicalKeyboardKey.quote,
  control: true,
);
const _searchSlashShortcut = SingleActivator(LogicalKeyboardKey.slash);
const _compactToolbarHeight = 38.0;

const _digitKeys = <LogicalKeyboardKey>[
  LogicalKeyboardKey.digit1,
  LogicalKeyboardKey.digit2,
  LogicalKeyboardKey.digit3,
  LogicalKeyboardKey.digit4,
  LogicalKeyboardKey.digit5,
  LogicalKeyboardKey.digit6,
  LogicalKeyboardKey.digit7,
  LogicalKeyboardKey.digit8,
  LogicalKeyboardKey.digit9,
];
const _numpadDigitKeys = <LogicalKeyboardKey>[
  LogicalKeyboardKey.numpad1,
  LogicalKeyboardKey.numpad2,
  LogicalKeyboardKey.numpad3,
  LogicalKeyboardKey.numpad4,
  LogicalKeyboardKey.numpad5,
  LogicalKeyboardKey.numpad6,
  LogicalKeyboardKey.numpad7,
  LogicalKeyboardKey.numpad8,
  LogicalKeyboardKey.numpad9,
];
const _physicalDigitKeys = <PhysicalKeyboardKey>[
  PhysicalKeyboardKey.digit1,
  PhysicalKeyboardKey.digit2,
  PhysicalKeyboardKey.digit3,
  PhysicalKeyboardKey.digit4,
  PhysicalKeyboardKey.digit5,
  PhysicalKeyboardKey.digit6,
  PhysicalKeyboardKey.digit7,
  PhysicalKeyboardKey.digit8,
  PhysicalKeyboardKey.digit9,
];
const _physicalNumpadDigitKeys = <PhysicalKeyboardKey>[
  PhysicalKeyboardKey.numpad1,
  PhysicalKeyboardKey.numpad2,
  PhysicalKeyboardKey.numpad3,
  PhysicalKeyboardKey.numpad4,
  PhysicalKeyboardKey.numpad5,
  PhysicalKeyboardKey.numpad6,
  PhysicalKeyboardKey.numpad7,
  PhysicalKeyboardKey.numpad8,
  PhysicalKeyboardKey.numpad9,
];

int? _digitIndexForEvent(
  KeyEvent event, {
  required bool allowPhysicalFallback,
}) {
  final topRow = _digitKeys.indexOf(event.logicalKey);
  if (topRow != -1) return topRow;
  final numpad = _numpadDigitKeys.indexOf(event.logicalKey);
  if (numpad != -1) return numpad;
  if (!allowPhysicalFallback) return null;
  final physicalTop = _physicalDigitKeys.indexOf(event.physicalKey);
  if (physicalTop != -1) return physicalTop;
  final physicalNumpad = _physicalNumpadDigitKeys.indexOf(event.physicalKey);
  if (physicalNumpad != -1) return physicalNumpad;
  return null;
}

/// The register: curated picks and catalog search share one active cart.
class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key, required this.session});

  final PosSession session;

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  Register _register = Register();
  final _searchController = TextEditingController();
  late final _searchFocus = FocusNode(
    debugLabel: 'register-search',
    onKeyEvent: _handleSearchKeyEvent,
  );
  final _resultsFocus = FocusNode(debugLabel: 'register-results');
  final _cache = ProductCache.instance;
  final _sync = SyncService.instance;
  final _connectivity = ConnectivityService.instance;

  Timer? _debounce;
  String _query = '';
  bool _searchActive = false;
  List<CatalogVariant> _results = [];
  bool _catalogLoading = false;
  String? _catalogError;
  QuickPickerLayout? _pickerLayout;
  String? _selectedGroupKey;
  bool? _preferGrid;
  bool _pickerLoading = false;
  bool _pickerUnavailable = false;
  bool _pickerStale = false;
  int? _highlightedResultIndex;

  bool get _showGrid =>
      !_searchActive && (_preferGrid ?? (_pickerLayout?.hasItems ?? false));

  bool get _isSearchPending => _searchActive && _query != _searchController.text;

  bool get _canPickResult =>
      !_showGrid &&
      _catalogError == null &&
      !_isSearchPending &&
      _results.isNotEmpty;

  bool get _hasTextInputFocus =>
      _searchFocus.hasFocus ||
      FocusManager.instance.primaryFocus?.context?.widget is EditableText;

  /// The most recent completed sale, kept so Ctrl+P can reprint it.
  _CompletedSale? _lastSale;

  @override
  void initState() {
    super.initState();
    _results = _cache.searchVariants('');
    _restoreCarts();
    _connectivity.addListener(_onConnectivityChanged);
    _searchFocus.addListener(_onSearchFocusChanged);
    _refreshRegister();
    _sync.flushQueue();
    // Handle register keys here so they also work with focus in search on web.
    HardwareKeyboard.instance.addHandler(_handleKey);
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_handleKey);
    _debounce?.cancel();
    _connectivity.removeListener(_onConnectivityChanged);
    _searchFocus.removeListener(_onSearchFocusChanged);
    _searchController.dispose();
    _searchFocus.dispose();
    _resultsFocus.dispose();
    _register.removeListener(_persistCarts);
    _register.dispose();
    super.dispose();
  }

  void _onSearchFocusChanged() {
    if (!mounted) return;
    setState(() {
      if (_searchFocus.hasFocus) {
        _highlightedResultIndex = null;
      }
    });
  }

  /// Bring back the carts parked on this POS — they outlive a shift close and an
  /// app restart. Runs before the cashier can touch the placeholder register, so
  /// it only swaps in the saved carts when nothing has been rung yet.
  Future<void> _restoreCarts() async {
    final restored = await CartStore.instance.load(widget.session.posId);
    if (!mounted) {
      restored?.dispose();
      return;
    }
    if (restored != null && _register.isPristine) {
      _register.dispose();
      _register = restored;
    } else {
      restored?.dispose();
    }
    _register.addListener(_persistCarts);
    if (!_register.isPristine && !identical(_register, restored)) {
      _persistCarts();
    }
    setState(() {});
  }

  /// Save the register on every edit so a parked sale is never lost. Writes
  /// coalesce in [CartStore], so rapid edits don't hammer storage.
  void _persistCarts() {
    CartStore.instance.save(widget.session.posId, _register);
  }

  bool _isOpeningCheckout = false;
  bool _isOpeningOrderDump = false;
  DateTime? _lastChargeShortcutPressTime;

  Future<void> _openOrderDump() async {
    if (_isOpeningOrderDump || !mounted) return;
    _isOpeningOrderDump = true;
    try {
      await showOrderDumpDialog(context, posId: widget.session.posId);
    } finally {
      _isOpeningOrderDump = false;
    }
  }

  String get _chargeButtonLabel => tr('register.charge', {
    'shortcut': 'Ctrl+${_chargeShortcut.trigger.keyLabel}',
  });

  KeyEventResult _handleSearchKeyEvent(FocusNode node, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    if (ModalRoute.of(context)?.isCurrent != true) {
      return KeyEventResult.ignored;
    }
    final keyboard = HardwareKeyboard.instance;
    final noModifiers =
        !keyboard.isAltPressed &&
        !keyboard.isControlPressed &&
        !keyboard.isMetaPressed &&
        !keyboard.isShiftPressed;
    if (noModifiers && event.logicalKey == LogicalKeyboardKey.arrowDown) {
      if (event is KeyDownEvent) {
        _flushPendingSearch();
        if (_canPickResult) {
          _enterResultPickMode();
          return KeyEventResult.handled;
        }
      }
      return KeyEventResult.ignored;
    }
    return KeyEventResult.ignored;
  }

  KeyEventResult _handleResultsKeyEvent(FocusNode node, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    if (ModalRoute.of(context)?.isCurrent != true) {
      return KeyEventResult.ignored;
    }
    final keyboard = HardwareKeyboard.instance;
    final noModifiers =
        !keyboard.isAltPressed &&
        !keyboard.isControlPressed &&
        !keyboard.isMetaPressed &&
        !keyboard.isShiftPressed;
    if (!noModifiers || !_canPickResult) return KeyEventResult.ignored;
    final key = event.logicalKey;

    if (key == LogicalKeyboardKey.arrowDown) {
      if (event is KeyDownEvent) {
        final next =
            _highlightedResultIndex == null
                ? 0
                : (_highlightedResultIndex! + 1).clamp(0, _results.length - 1);
        setState(() => _highlightedResultIndex = next);
      }
      return KeyEventResult.handled;
    }

    if (key == LogicalKeyboardKey.arrowUp) {
      if (event is KeyDownEvent) {
        final current = _highlightedResultIndex;
        if (current == null || current <= 0) {
          _searchFocus.requestFocus();
          _searchController.selection = TextSelection.collapsed(
            offset: _searchController.text.length,
          );
        } else {
          setState(() => _highlightedResultIndex = current - 1);
        }
      }
      return KeyEventResult.handled;
    }

    if ((key == LogicalKeyboardKey.enter ||
            key == LogicalKeyboardKey.numpadEnter) &&
        _highlightedResultIndex != null) {
      if (event is KeyDownEvent) {
        _pickResultAt(_highlightedResultIndex!);
      }
      return KeyEventResult.handled;
    }

    return KeyEventResult.ignored;
  }

  /// Register shortcuts stay on the frontmost route.
  bool _handleKey(KeyEvent event) {
    if (event is KeyUpEvent) return false;
    if (ModalRoute.of(context)?.isCurrent != true) return false;
    if (event is KeyDownEvent &&
        (event.logicalKey == LogicalKeyboardKey.f8 ||
            _orderDumpShortcut.accepts(event, HardwareKeyboard.instance))) {
      _openOrderDump();
      return true;
    }
    if (_handleCartShortcut(event, onCharge: _checkout)) return true;
    if (_handleDigitPickShortcut(event)) return true;
    if (event is! KeyDownEvent) return false;
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.f2 ||
        (!_hasTextInputFocus &&
            _searchSlashShortcut.accepts(event, HardwareKeyboard.instance))) {
      _searchFocus.requestFocus();
      _searchController.selection = TextSelection(
        baseOffset: 0,
        extentOffset: _searchController.text.length,
      );
      return true;
    }
    if (key == LogicalKeyboardKey.f4) {
      _selectView(grid: !_showGrid);
      return true;
    }
    if (key == LogicalKeyboardKey.escape) {
      if (_searchController.text.isNotEmpty) {
        _clearSearch();
        return true;
      }
      if (_highlightedResultIndex != null) {
        setState(() => _highlightedResultIndex = null);
        return true;
      }
    }
    return false;
  }

  bool _handleDigitPickShortcut(KeyEvent event) {
    final keyboard = HardwareKeyboard.instance;
    final hasCtrlOrMeta = keyboard.isControlPressed || keyboard.isMetaPressed;
    final isAltOnly =
        keyboard.isAltPressed && !hasCtrlOrMeta && !keyboard.isShiftPressed;
    final noModifiers =
        !keyboard.isAltPressed && !hasCtrlOrMeta && !keyboard.isShiftPressed;

    // Alt+1..9 picks directly from the visible list even while typing in search.
    if (isAltOnly && !_showGrid && _catalogError == null) {
      final index = _digitIndexForEvent(event, allowPhysicalFallback: true);
      if (index != null) {
        if (event is KeyDownEvent &&
            !_isSearchPending &&
            index < _results.length) {
          _pickResultAt(index);
        }
        return true;
      }
    }

    if (!noModifiers || _hasTextInputFocus || !_canPickResult) return false;

    final index = _digitIndexForEvent(event, allowPhysicalFallback: false);
    if (index != null) {
      if (event is KeyDownEvent && index < _results.length) {
        _pickResultAt(index);
      }
      return true;
    }

    return false;
  }

  bool _handleCartShortcut(KeyEvent event, {required VoidCallback onCharge}) {
    final keyboard = HardwareKeyboard.instance;
    if (_newCartShortcut.accepts(event, keyboard)) {
      if (event is KeyDownEvent) _register.addCart();
      return true;
    }
    if (!_chargeShortcut.accepts(event, keyboard)) return false;
    if (event is KeyDownEvent) _chargeFromShortcut(onCharge);
    return true;
  }

  void _chargeFromShortcut(VoidCallback onCharge) {
    if (_isOpeningCheckout || _register.active.isEmpty) return;
    final now = DateTime.now();
    final lastPress = _lastChargeShortcutPressTime;
    if (lastPress != null &&
        now.difference(lastPress) < const Duration(milliseconds: 500)) {
      return;
    }
    _lastChargeShortcutPressTime = now;
    onCharge();
  }

  void _onConnectivityChanged() {
    // A link came back — try to drain any orders rung while offline.
    if (!mounted) return;
    setState(() {});
    if (_connectivity.isOnline) {
      _sync.flushQueue();
      _refreshRegister();
    }
  }

  Future<void> _refreshRegister() async {
    await Future.wait([_refreshCatalog(), _refreshQuickPicker()]);
  }

  Future<void> _refreshCatalog() async {
    if (_catalogLoading) return;
    setState(() {
      _catalogLoading = true;
      _catalogError = null;
    });
    try {
      await _sync.refreshCatalog();
    } on GraphQLAppException catch (e) {
      // Offline is fine as long as the cache already holds the catalog.
      if (mounted && _cache.isEmpty) _catalogError = e.message;
    } finally {
      if (mounted) {
        setState(() {
          _catalogLoading = false;
          _results = _cache.searchVariants(_query);
          if (_highlightedResultIndex != null &&
              _highlightedResultIndex! >= _results.length) {
            _highlightedResultIndex =
                _results.isEmpty ? null : _results.length - 1;
          }
        });
      }
    }
  }

  Future<void> _refreshQuickPicker() async {
    if (_pickerLoading || !AppConfig.instance.hasApiUrl) return;
    final cache = QuickPickerCache(
      endpoint: AppConfig.instance.graphqlEndpoint,
      posId: widget.session.posId,
    );
    setState(() {
      _pickerLoading = true;
      _pickerUnavailable = false;
    });

    try {
      if (_pickerLayout == null) {
        final saved = await cache.load();
        if (!mounted) return;
        if (saved != null) {
          setState(() {
            _pickerLayout = saved;
            _pickerStale = true;
          });
        }
      }

      final data = await GraphQLService.instance.query(
        Ops.posQuickPicker,
        variables: {'posSessionId': widget.session.id},
      );
      final json = data['posQuickPicker'] as Map<String, dynamic>;
      final layout = QuickPickerLayout.fromJson(json);
      if (layout.posId != widget.session.posId) {
        throw const FormatException(
          'Quick Picker layout belongs to another register',
        );
      }
      if (!mounted) return;
      setState(() {
        _pickerLayout = layout;
        _pickerStale = false;
        if (!layout.groups.any((group) => group.key == _selectedGroupKey)) {
          _selectedGroupKey = null;
        }
      });
      await cache.save(json);
    } on GraphQLAppException catch (error) {
      if (!mounted) return;
      setState(() {
        if (!error.isNetworkError) _pickerLayout = null;
        _pickerStale = _pickerLayout != null;
        _pickerUnavailable = _pickerLayout == null;
      });
    } on FormatException {
      _markPickerUnavailable();
    } on TypeError {
      _markPickerUnavailable();
    } finally {
      if (mounted) setState(() => _pickerLoading = false);
    }
  }

  void _markPickerUnavailable() {
    if (!mounted) return;
    setState(() {
      _pickerStale = _pickerLayout != null;
      _pickerUnavailable = _pickerLayout == null;
    });
  }

  void _onSearchChanged(String text) {
    _debounce?.cancel();
    final active = text.trim().isNotEmpty;
    if (!active) {
      _applySearch('');
      return;
    }
    setState(() => _searchActive = true);
    _debounce = Timer(
      const Duration(milliseconds: 180),
      () => _applySearch(text),
    );
  }

  void _applySearch(String text) {
    setState(() {
      _searchActive = text.trim().isNotEmpty;
      _query = text;
      _results = _cache.searchVariants(text);
      _highlightedResultIndex = null;
    });
  }

  void _flushPendingSearch() {
    if (_searchController.text == _query) return;
    _debounce?.cancel();
    _applySearch(_searchController.text);
  }

  void _enterResultPickMode() {
    if (_results.isEmpty) return;
    _resultsFocus.requestFocus();
    setState(() => _highlightedResultIndex = 0);
  }

  void _pickResultAt(int index) {
    if (index < 0 || index >= _results.length) return;
    _addVariant(_results[index]);
    if (!_searchFocus.hasFocus) {
      setState(() => _highlightedResultIndex = index);
    }
  }

  void _clearSearch() {
    _debounce?.cancel();
    _searchController.clear();
    _applySearch('');
  }

  void _selectView({required bool grid}) {
    if (grid) _clearSearch();
    setState(() {
      _preferGrid = grid;
      if (grid) _highlightedResultIndex = null;
    });
  }

  void _submitSearch(String input) {
    final text = input.trim().toLowerCase();
    if (text.isEmpty) return;
    _debounce?.cancel();
    final results = _cache.searchVariants(text);
    final exactSku = results.where(
      (item) => item.variant.sku.toLowerCase() == text,
    );
    final exact =
        exactSku.isNotEmpty
            ? exactSku
            : results.where(
              (item) => item.variant.barcode?.toLowerCase() == text,
            );
    if (exact.length == 1) {
      _addVariant(exact.first);
      _clearSearch();
      _searchFocus.requestFocus();
      return;
    }
    if (!_searchActive || _query != input) {
      setState(() {
        _searchActive = true;
        _query = input;
        _results = results;
      });
    }
    if (results.isNotEmpty) {
      _enterResultPickMode();
    }
  }

  void _addVariant(CatalogVariant item) =>
      _register.active.add(item.product, item.variant);

  /// Close a cart tab. Empty carts close instantly; carts with items prompt
  /// first so a half-rung sale is not discarded by accident.
  Future<void> _closeCart(int index) async {
    final cart = _register.carts[index];
    if (!cart.isEmpty) {
      final n = cart.lines.length;
      final discard = await showDialog<bool>(
        context: context,
        builder:
            (ctx) => AlertDialog(
              title: Text(
                tr('register.closeCartTitle', {
                  'name': _register.labelFor(index),
                }),
              ),
              content: Text(tr('register.closeCartBody', {'count': n})),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: Text(tr('register.keep')),
                ),
                FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: Text(tr('register.discard')),
                ),
              ],
            ),
      );
      if (discard != true) return;
    }
    _register.closeCart(index);
  }

  /// Rename a cart tab. A blank name reverts it to the auto "C{n}".
  Future<void> _renameCart(int index) async {
    final cart = _register.carts[index];
    final controller = TextEditingController(text: cart.label ?? '');
    final name = await showDialog<String>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text(tr('register.nameCartTitle')),
            content: TextField(
              controller: controller,
              autofocus: true,
              onSubmitted: (v) => Navigator.pop(ctx, v),
              decoration: InputDecoration(
                hintText: tr('register.cartNameHint'),
                border: const OutlineInputBorder(),
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: Text(tr('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, controller.text),
                child: Text(tr('common.save')),
              ),
            ],
          ),
    );
    if (name != null) cart.rename(name);
  }

  Future<void> _closeShift() async {
    // Try to flush any queued offline sales first so they sync into this open
    // shift and are reflected in the drawer's expected cash figure.
    if (_sync.pendingCount > 0) {
      await _sync.flushQueue();
    }
    if (!mounted) return;
    final unsyncedForShift =
        _sync.queuedOrders
            .where((o) => o.posSessionId == widget.session.id)
            .length;
    // Best effort: the dialog still works offline, just without the figure.
    num? expectedCash;
    try {
      final data = await GraphQLService.instance.query(
        Ops.sessionExpectedCash,
        variables: {'id': widget.session.id},
      );
      final session = data['posSession'] as Map<String, dynamic>?;
      expectedCash = session?['expectedCashMinor'] as num?;
    } on GraphQLAppException {
      expectedCash = null;
    }
    if (!mounted) return;
    final expected = expectedCash;
    final controller = TextEditingController(text: '0');
    final confirmed = await showDialog<bool>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text(tr('register.closeShift')),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (unsyncedForShift > 0) ...[
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: Colors.amber.shade50,
                      border: Border.all(color: Colors.amber.shade400),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      tr('session.unsyncedQueuedWarning', {
                        'count': unsyncedForShift,
                      }),
                      style: TextStyle(
                        fontSize: 13,
                        color: Colors.amber.shade900,
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                ],
                if (expected != null) ...[
                  Text(
                    tr('session.drawerShouldHold', {
                      'amount': Money.format(expected),
                    }),
                    style: const TextStyle(
                      fontWeight: FontWeight.bold,
                      fontSize: 16,
                    ),
                  ),
                  const SizedBox(height: 8),
                ],
                Text(tr('session.countCashToClose')),
                const SizedBox(height: 12),
                TextField(
                  controller: controller,
                  keyboardType: TextInputType.number,
                  inputFormatters: [ThousandsSeparatorInputFormatter()],
                  decoration: InputDecoration(
                    labelText: tr('session.closingCashCount'),
                    border: const OutlineInputBorder(),
                  ),
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, false),
                child: Text(tr('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, true),
                child: Text(tr('register.closeShift')),
              ),
            ],
          ),
    );
    final closingText = controller.text;
    controller.dispose();
    if (confirmed != true) return;
    try {
      await GraphQLService.instance.mutate(
        Ops.closeSession,
        variables: {
          'id': widget.session.id,
          'closingCashMinor': Money.parse(closingText),
        },
      );
      // The shift is closed server-side; drop the offline-resume cache so the
      // next launch can't reopen the register on a dead session.
      final posId = AppConfig.instance.posId;
      if (posId != null) await SessionStore.instance.clear(posId);
      if (mounted) RouterScreen.goHome(context);
    } on GraphQLAppException catch (e) {
      _toast(e.message);
    }
  }

  Future<void> _logout() async {
    final pending = _sync.pendingCount;
    final confirmed = await showDialog<bool>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text(tr('auth.confirmLogoutTitle')),
            content: Text(
              pending > 0
                  ? tr('auth.confirmLogoutWithQueued', {'count': pending})
                  : tr('auth.confirmLogoutBody'),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, false),
                child: Text(tr('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, true),
                child: Text(tr('register.logout')),
              ),
            ],
          ),
    );
    if (confirmed != true) return;
    await AuthService.instance.logout();
    if (mounted) RouterScreen.goHome(context);
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final inlineStatus = MediaQuery.sizeOf(context).width >= 600;
    final compactIconStyle = IconButton.styleFrom(
      minimumSize: const Size(32, 32),
      padding: EdgeInsets.zero,
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    );
    const compactIconConstraints = BoxConstraints(minWidth: 32, minHeight: 32);

    return CallbackShortcuts(
      // Ctrl+P reprints the last completed sale. Works on the Windows/Linux
      // desktop register; on web the browser may claim the shortcut first.
      bindings: <ShortcutActivator, VoidCallback>{
        const SingleActivator(LogicalKeyboardKey.keyP, control: true):
            () => _printLastSale(),
      },
      child: Scaffold(
        appBar: AppBar(
          toolbarHeight: _compactToolbarHeight,
          leadingWidth: 36,
          titleSpacing: 4,
          shape:
              inlineStatus
                  ? Border(
                    bottom: BorderSide(color: Theme.of(context).dividerColor),
                  )
                  : null,
          leading: Padding(
            padding: const EdgeInsets.only(left: 10, right: 4),
            child: Center(
              child: Image.asset('assets/logo.png', width: 20, height: 20),
            ),
          ),
          title: Text(
            '${tr('register.title')} · ${AppConfig.instance.posId ?? ''}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
          ),
          actions: [
            if (inlineStatus)
              _StatusBar(
                connectivity: _connectivity,
                sync: _sync,
                compactPill: true,
              ),
            const LanguageSelectorButton(iconOnly: true, compact: true),
            AnimatedBuilder(
              animation: _sync,
              builder: (context, _) {
                final pendingDumps = _sync.pendingDumpCount;
                final icon = const Icon(Icons.playlist_add);
                return IconButton(
                  key: const ValueKey('register-order-dump-button'),
                  tooltip: tr('register.orderDumpTooltip'),
                  icon:
                      pendingDumps > 0
                          ? Badge.count(count: pendingDumps, child: icon)
                          : icon,
                  iconSize: 18,
                  padding: EdgeInsets.zero,
                  constraints: compactIconConstraints,
                  style: compactIconStyle,
                  onPressed: _openOrderDump,
                );
              },
            ),
            IconButton(
              tooltip: tr('register.refreshCatalog'),
              icon: const Icon(Icons.sync),
              iconSize: 18,
              padding: EdgeInsets.zero,
              constraints: compactIconConstraints,
              style: compactIconStyle,
              onPressed:
                  _catalogLoading || _pickerLoading ? null : _refreshRegister,
            ),
            IconButton(
              tooltip: tr('register.shiftOrders'),
              icon: const Icon(Icons.receipt_long),
              iconSize: 18,
              padding: EdgeInsets.zero,
              constraints: compactIconConstraints,
              style: compactIconStyle,
              onPressed:
                  () => Navigator.of(context).push(
                    MaterialPageRoute(
                      builder:
                          (_) => OrderHistoryScreen(
                            posSessionId: widget.session.id,
                          ),
                    ),
                  ),
            ),
            SizedBox(
              width: 32,
              height: 32,
              child: PopupMenuButton<String>(
                padding: EdgeInsets.zero,
                iconSize: 18,
                style: compactIconStyle,
                onSelected: (v) {
                  if (v == 'language') {
                    LanguageSelectorButton.showLanguageDialog(context);
                  }
                  if (v == 'close') _closeShift();
                  if (v == 'logout') _logout();
                },
                itemBuilder:
                    (_) => [
                      PopupMenuItem(
                        value: 'language',
                        child: Row(
                          children: [
                            const Icon(Icons.language, size: 18),
                            const SizedBox(width: 8),
                            Flexible(
                              child: Text(
                                '${tr('common.language')} (${I18nService.instance.currentLocaleName})',
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ],
                        ),
                      ),
                      PopupMenuItem(
                        value: 'close',
                        child: Text(tr('register.closeShift')),
                      ),
                      PopupMenuItem(
                        value: 'logout',
                        child: Text(tr('register.logout')),
                      ),
                    ],
              ),
            ),
            const SizedBox(width: 4),
          ],
          bottom:
              inlineStatus
                  ? null
                  : PreferredSize(
                    preferredSize: const Size.fromHeight(20),
                    child: _StatusBar(connectivity: _connectivity, sync: _sync),
                  ),
        ),
        body: AnimatedBuilder(
          animation: _register,
          builder:
              (context, _) => LayoutBuilder(
                builder: (context, constraints) {
                  final showCartPane = constraints.maxWidth >= 1100;
                  return Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (showCartPane) ...[
                        _buildCartRail(),
                        const VerticalDivider(width: 1),
                      ],
                      Expanded(
                        child: Column(
                          children: [
                            _buildToolbar(),
                            if (_catalogLoading || _pickerLoading)
                              const LinearProgressIndicator(),
                            _buildOpenPriceActions(),
                            Expanded(
                              child: Focus(
                                focusNode: _resultsFocus,
                                skipTraversal: true,
                                onKeyEvent: _handleResultsKeyEvent,
                                child:
                                    _showGrid
                                        ? _buildQuickPicker()
                                        : _buildResults(),
                              ),
                            ),
                            if (!showCartPane) _buildCartSummary(),
                          ],
                        ),
                      ),
                      if (showCartPane) ...[
                        const VerticalDivider(width: 1),
                        SizedBox(
                          key: const ValueKey('register-cart-pane'),
                          width: constraints.maxWidth / 3,
                          child: _buildCartPane(),
                        ),
                      ],
                    ],
                  );
                },
              ),
        ),
      ),
    );
  }

  Widget _buildToolbar() {
    final scheme = Theme.of(context).colorScheme;
    final searchBorder = OutlineInputBorder(
      borderRadius: PosTheme.borderRadius,
      borderSide: PosTheme.borderSide(scheme),
    );
    final search = TextField(
      controller: _searchController,
      focusNode: _searchFocus,
      autofocus: MediaQuery.sizeOf(context).width >= 800,
      onChanged: _onSearchChanged,
      onSubmitted: _submitSearch,
      textInputAction: TextInputAction.search,
      style: const TextStyle(fontSize: 14),
      decoration: InputDecoration(
        isDense: true,
        filled: true,
        fillColor: scheme.surface,
        contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
        prefixIcon: const Icon(Icons.search, size: 18),
        prefixIconConstraints: const BoxConstraints(
          minWidth: 32,
          minHeight: 30,
        ),
        suffixIcon:
            _searchActive
                ? IconButton(
                  tooltip: tr('register.clearSearch'),
                  icon: const Icon(Icons.clear, size: 16),
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(
                    minWidth: 30,
                    minHeight: 30,
                  ),
                  style: IconButton.styleFrom(
                    minimumSize: const Size(30, 30),
                    padding: EdgeInsets.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  onPressed: _clearSearch,
                )
                : null,
        suffixIconConstraints: const BoxConstraints(
          minWidth: 30,
          minHeight: 30,
        ),
        hintText: tr('register.searchHint'),
        border: searchBorder,
        enabledBorder: searchBorder,
        focusedBorder: OutlineInputBorder(
          borderRadius: PosTheme.borderRadius,
          borderSide: BorderSide(color: scheme.primary, width: 1.5),
        ),
      ),
    );
    final toggle = SegmentedButton<bool>(
      segments: [
        ButtonSegment(
          value: true,
          label: Text(tr('register.gridView')),
          icon: const Icon(Icons.grid_view_rounded, size: 16),
        ),
        ButtonSegment(
          value: false,
          label: Text(tr('register.listView')),
          icon: const Icon(Icons.view_list_rounded, size: 16),
        ),
      ],
      selected: {_showGrid},
      showSelectedIcon: false,
      style: SegmentedButton.styleFrom(
        visualDensity: const VisualDensity(horizontal: -2, vertical: -3),
        padding: const EdgeInsets.symmetric(horizontal: 10),
        textStyle: const TextStyle(fontSize: 13),
        backgroundColor: scheme.surface,
        foregroundColor: scheme.onSurfaceVariant,
        selectedBackgroundColor: PosTheme.activeFill(scheme),
        selectedForegroundColor: scheme.onPrimaryContainer,
        side: PosTheme.borderSide(scheme),
        shape: const RoundedRectangleBorder(
          borderRadius: PosTheme.borderRadius,
        ),
      ).copyWith(
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        minimumSize: const WidgetStatePropertyAll(Size(0, 32)),
      ),
      onSelectionChanged: (selection) => _selectView(grid: selection.single),
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
      child: LayoutBuilder(
        builder:
            (context, constraints) =>
                constraints.maxWidth < 550
                    ? Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [search, const SizedBox(height: 6), toggle],
                    )
                    : Row(
                      children: [
                        Expanded(child: search),
                        const SizedBox(width: 8),
                        toggle,
                      ],
                    ),
      ),
    );
  }

  Map<String, int> _activeCartQuantities() {
    final quantities = <String, int>{};
    for (final line in _register.active.lines) {
      quantities.update(
        line.variant.id,
        (qty) => qty + line.qty,
        ifAbsent: () => line.qty,
      );
    }
    return quantities;
  }

  Widget _buildQuickPicker() {
    final layout = _pickerLayout;
    if (layout == null || !layout.hasItems) {
      final message =
          _pickerUnavailable
              ? tr('register.quickPickerUnavailable')
              : tr('register.quickPickerEmpty');
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child:
              _pickerLoading && layout == null
                  ? const CircularProgressIndicator()
                  : Text(message, textAlign: TextAlign.center),
        ),
      );
    }

    return QuickPickerGrid(
      groups: layout.groups,
      selectedKey: _selectedGroupKey ?? layout.defaultGroupKey!,
      onGroupSelected: (key) => setState(() => _selectedGroupKey = key),
      findVariant: _cache.findVariant,
      quantities: _activeCartQuantities(),
      usingSavedLayout: _pickerStale,
      onAdd: _addVariant,
    );
  }

  /// Open-price hardware keeps its own one-row palette and price prompt.
  Widget _buildOpenPriceActions() {
    final items = _cache.openPriceProducts;
    if (items.isEmpty) return const SizedBox.shrink();
    final scheme = Theme.of(context).colorScheme;
    return Align(
      alignment: Alignment.centerLeft,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(10, 0, 10, 4),
        child: Row(
          spacing: 6,
          children: [
            for (final product in items)
              ActionChip(
                elevation: 0,
                pressElevation: 0,
                visualDensity: VisualDensity.compact,
                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                backgroundColor: scheme.surface,
                side: PosTheme.borderSide(scheme),
                shape: const RoundedRectangleBorder(
                  borderRadius: PosTheme.borderRadius,
                ),
                avatar: const Icon(Icons.add, size: 16),
                label: Text(product.name),
                onPressed: () => _pickOpenPrice(product),
              ),
          ],
        ),
      ),
    );
  }

  /// Prompt for a lump price and add an open-price line to the cart.
  Future<void> _pickOpenPrice(Product product) async {
    if (product.variants.isEmpty) return;
    final controller = TextEditingController();
    num submit() => Money.parse(controller.text);
    final priceMinor = await showDialog<num>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text(product.name),
            content: TextField(
              controller: controller,
              autofocus: true,
              keyboardType: TextInputType.number,
              inputFormatters: [ThousandsSeparatorInputFormatter()],
              onSubmitted: (_) => Navigator.pop(ctx, submit()),
              decoration: InputDecoration(
                labelText: tr('register.price'),
                border: const OutlineInputBorder(),
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: Text(tr('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, submit()),
                child: Text(tr('register.add')),
              ),
            ],
          ),
    );
    if (priceMinor != null && priceMinor > 0) {
      _register.active.addOpenPrice(
        product,
        product.variants.first,
        priceMinor,
      );
    }
  }

  Widget _buildResults() {
    if (_catalogError != null) {
      return ErrorRetry(message: _catalogError!, onRetry: _refreshCatalog);
    }
    if (_isSearchPending) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_results.isEmpty) {
      return Center(child: Text(tr('register.noMatchingProducts')));
    }
    final scheme = Theme.of(context).colorScheme;
    final directPickActive = !_hasTextInputFocus;
    final quantities = _activeCartQuantities();
    return ListView.separated(
      key: PageStorageKey('register-variant-list:$_query'),
      itemCount: _results.length,
      separatorBuilder: (_, _) => const Divider(height: 1),
      itemBuilder: (context, i) {
        final item = _results[i];
        final product = item.product;
        final variant = item.variant;
        final label = variant.label;
        final qty = quantities[variant.id] ?? 0;
        return ListTile(
          key: ValueKey(variant.id),
          dense: true,
          visualDensity: const VisualDensity(horizontal: 0, vertical: -3),
          minVerticalPadding: 4,
          minLeadingWidth: 22,
          horizontalTitleGap: 10,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 10,
            vertical: 0,
          ),
          selected: _highlightedResultIndex == i,
          selectedTileColor: scheme.primaryContainer.withValues(alpha: 0.35),
          leading:
              i < 9
                  ? _ResultShortcutBadge(
                    number: i + 1,
                    directActive: directPickActive,
                  )
                  : const SizedBox(width: 22),
          title: Text(
            label == null || label.isEmpty
                ? product.name
                : '${product.name} · $label',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500),
          ),
          subtitle: Text(
            variant.sku,
            style: const TextStyle(fontSize: 11.5, fontFamily: 'monospace'),
          ),
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (qty > 0) ...[
                Text(
                  '×$qty',
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.bold,
                    color: scheme.primary,
                  ),
                ),
                const SizedBox(width: 8),
              ],
              Text(
                Money.format(variant.priceMinor),
                style: const TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.bold,
                ),
              ),
            ],
          ),
          onTap: () => _addVariant(item),
        );
      },
    );
  }

  Widget _buildCartSummary() {
    final cart = _register.active;
    final count = cart.lines.fold<int>(0, (count, line) => count + line.qty);
    final scheme = Theme.of(context).colorScheme;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: scheme.surface,
        border: Border(top: BorderSide(color: scheme.outlineVariant)),
      ),
      child: SafeArea(
        top: false,
        minimum: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        child: Row(
          children: [
            Expanded(
              child: OutlinedButton.icon(
                style: OutlinedButton.styleFrom(
                  elevation: 0,
                  shadowColor: Colors.transparent,
                  backgroundColor: scheme.surface,
                  foregroundColor: scheme.onSurface,
                  side: PosTheme.borderSide(scheme),
                  shape: const RoundedRectangleBorder(
                    borderRadius: PosTheme.borderRadius,
                  ),
                  minimumSize: const Size(0, 36),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: _openCartSheet,
                icon: const Icon(Icons.shopping_cart_outlined, size: 16),
                label: Text(
                  tr('register.openCart', {
                    'count': count,
                    'total': Money.format(cart.totalMinor),
                  }),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ),
            const SizedBox(width: 8),
            FilledButton(
              style: FilledButton.styleFrom(
                elevation: 0,
                shadowColor: Colors.transparent,
                shape: const RoundedRectangleBorder(
                  borderRadius: PosTheme.borderRadius,
                ),
                minimumSize: const Size(0, 36),
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 8,
                ),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              onPressed: cart.isEmpty ? null : _checkout,
              child: Text(_chargeButtonLabel),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _openCartSheet() => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    builder: (sheetContext) {
      void closeAndRun(VoidCallback action) {
        Navigator.of(sheetContext).pop();
        action();
      }

      void charge() => closeAndRun(_checkout);

      return FractionallySizedBox(
        heightFactor: 0.85,
        child: SafeArea(
          top: false,
          child: Focus(
            autofocus: true,
            skipTraversal: true,
            onKeyEvent:
                (_, event) =>
                    _handleCartShortcut(event, onCharge: charge)
                        ? KeyEventResult.handled
                        : KeyEventResult.ignored,
            child: AnimatedBuilder(
              animation: _register,
              builder:
                  (context, _) => Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _buildCartRail(),
                      const VerticalDivider(width: 1),
                      Expanded(
                        child: _buildCartPane(
                          onCharge: charge,
                          onReturn: () => closeAndRun(_startReturnFromCart),
                        ),
                      ),
                    ],
                  ),
            ),
          ),
        ),
      );
    },
  );

  Widget _buildCartRail() => _CartRail(
    key: const ValueKey('register-cart-rail'),
    register: _register,
    onRename: _renameCart,
    onClose: _closeCart,
  );

  Widget _buildCartPane({VoidCallback? onCharge, VoidCallback? onReturn}) {
    // The body's AnimatedBuilder on _register (which forwards every cart's
    // notifications) drives rebuilds, so no inner listener is needed here.
    final cart = _register.active;
    final scheme = Theme.of(context).colorScheme;
    return Column(
      children: [
        Expanded(
          child:
              cart.isEmpty
                  ? Center(child: Text(tr('register.cartEmpty')))
                  : ListView.separated(
                    itemCount: cart.lines.length,
                    separatorBuilder: (_, _) => const Divider(height: 1),
                    itemBuilder:
                        (context, i) =>
                            _CartLineTile(cart: cart, line: cart.lines[i]),
                  ),
        ),
        const Divider(height: 1),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 6, 8, 4),
          child: Row(
            children: [
              Text(
                tr('register.total'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w500,
                ),
              ),
              Expanded(
                child: Text(
                  Money.format(cart.totalMinor),
                  textAlign: TextAlign.end,
                  style: const TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.bold,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              IconButton(
                tooltip: tr('register.marginBreakdown'),
                icon: const Icon(Icons.insights_outlined),
                iconSize: 17,
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints(minWidth: 30, minHeight: 30),
                style: IconButton.styleFrom(
                  minimumSize: const Size(30, 30),
                  padding: EdgeInsets.zero,
                  backgroundColor: scheme.surface,
                  shape: PosTheme.outlinedShape(
                    scheme,
                    disabled: cart.isEmpty,
                  ),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: cart.isEmpty ? null : () => _showMargins(cart),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 2, 12, 10),
          child: Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  style: FilledButton.styleFrom(
                    elevation: 0,
                    shadowColor: Colors.transparent,
                    visualDensity: VisualDensity.compact,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    minimumSize: const Size(0, 34),
                    shape: const RoundedRectangleBorder(
                      borderRadius: PosTheme.borderRadius,
                    ),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                  ),
                  icon: const Icon(Icons.payments, size: 16),
                  label: Text(
                    _chargeButtonLabel,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onPressed: cart.isEmpty ? null : onCharge ?? _checkout,
                ),
              ),
              const SizedBox(width: 8),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(
                  elevation: 0,
                  shadowColor: Colors.transparent,
                  backgroundColor: scheme.surface,
                  foregroundColor: scheme.onSurface,
                  side: PosTheme.borderSide(scheme, disabled: cart.isEmpty),
                  visualDensity: VisualDensity.compact,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  minimumSize: const Size(0, 34),
                  shape: const RoundedRectangleBorder(
                    borderRadius: PosTheme.borderRadius,
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                icon: const Icon(Icons.assignment_return, size: 16),
                label: Text(tr('register.return')),
                onPressed:
                    cart.isEmpty ? null : onReturn ?? _startReturnFromCart,
              ),
            ],
          ),
        ),
      ],
    );
  }

  Future<void> _checkout() async {
    if (_isOpeningCheckout) return;
    _isOpeningCheckout = true;
    try {
      final cart = _register.active;
      if (cart.isEmpty) return;
      // Snapshot the lines and total now: a completed sale clears the cart right
      // after, but the receipt (offered below) still needs them.
      final lines =
          cart.lines
              .map(
                (l) => ReceiptLine(
                  name: l.displayName,
                  qty: l.qty,
                  unitPriceMinor: l.unitPriceMinor,
                  lineTotalMinor: l.lineTotalMinor,
                  unit: l.variant.unit,
                ),
              )
              .toList();
      final totalMinor = cart.totalMinor;
      final outcome = await showDialog<_CheckoutOutcome>(
        context: context,
        barrierDismissible: false,
        builder: (_) => _CheckoutDialog(cart: cart, session: widget.session),
      );
      if (outcome == null) return; // cancelled
      // A completed sale, not a discard: close the tab silently (no confirm).
      _register.closeCart(_register.activeIndex);
      _clearSearch();
      if (outcome.result.status == SubmitStatus.confirmed) {
        final sale = _CompletedSale(
          displayNumber: outcome.result.displayNumber,
          lines: lines,
          totalMinor: totalMinor,
          paidMinor: outcome.paidMinor,
          onAccountMinor: outcome.onAccountMinor,
          customer: outcome.customer,
          createdAt: DateTime.now(),
        );
        setState(() => _lastSale = sale);
        _announceSale(sale);
      } else {
        // Offline: the sale is queued and will sync once reconnected, but the
        // receipt is assembled and rendered entirely on-device, so it can still
        // be printed now. The server-assigned number isn't known yet (null →
        // "recorded" on the receipt); it'll appear once the queue flushes.
        final sale = _CompletedSale(
          displayNumber: null,
          lines: lines,
          totalMinor: totalMinor,
          paidMinor: outcome.paidMinor,
          onAccountMinor: outcome.onAccountMinor,
          customer: outcome.customer,
          createdAt: DateTime.now(),
        );
        setState(() => _lastSale = sale);
        _announceSale(sale, queued: true);
      }
    } finally {
      _isOpeningCheckout = false;
    }
  }

  /// Return flow driven by the cart: find past orders that contain every item
  /// in the cart, let the cashier pick one, and ring the return against it
  /// (prefilled with the cart quantities). On success, clear the cart.
  Future<void> _startReturnFromCart() async {
    final cart = _register.active;
    if (cart.isEmpty) return;
    // Sum the cart's quantities per variant — the demand to return.
    final demand = <String, int>{};
    for (final l in cart.lines) {
      demand[l.variant.id] = (demand[l.variant.id] ?? 0) + l.qty;
    }
    List<Map<String, dynamic>> candidates;
    try {
      final data = await GraphQLService.instance.query(
        Ops.ordersForReturn,
        variables: {'variantIds': demand.keys.toList(), 'limit': 50},
      );
      candidates =
          (data['ordersForReturn'] as List<dynamic>)
              .cast<Map<String, dynamic>>();
    } on GraphQLAppException catch (e) {
      _toast(
        e.isNetworkError ? tr('register.returnNeedsConnection') : e.message,
      );
      return;
    }
    if (!mounted) return;
    if (candidates.isEmpty) {
      _toast(tr('register.noReturnOrder'));
      return;
    }
    final done = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder:
            (_) => ReturnOrderPicker(
              candidates: candidates,
              demand: demand,
              posSessionId: widget.session.id,
            ),
      ),
    );
    if (done == true && mounted) {
      _register.active.clear();
      _toast(tr('history.returnRecorded'));
    }
  }

  /// Confirm the sale with a snackbar whose action opens the receipt choices
  /// (print or WhatsApp). Ctrl+P is the faster path to the same print.
  ///
  /// The snackbar is temporary and dismisses automatically after 10 seconds.
  /// [queued] flags an offline sale — the receipt still
  /// prints locally, it just hasn't synced to the server yet.
  void _announceSale(_CompletedSale sale, {bool queued = false}) {
    if (!mounted) return;
    final label =
        queued
            ? tr('register.saleQueued')
            : tr('register.saleCompleted', {
              'number': sale.displayNumber ?? tr('register.recorded'),
            });
    ScaffoldMessenger.of(context)
      // Replace any prior sale's lingering alert rather than queueing behind it.
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(label),
          duration: const Duration(seconds: 10),
          showCloseIcon: true,
          action: SnackBarAction(
            label: tr('receipt.receipt'),
            onPressed: () => _openReceiptActions(sale),
          ),
        ),
      );
  }

  /// Fetch the store header and assemble a [Receipt] for [sale].
  Future<Receipt> _receiptFor(_CompletedSale sale) async {
    final store = await ReceiptService.instance.storeInfo();
    final changeMinor =
        (sale.paidMinor != null && sale.paidMinor! > sale.totalMinor)
            ? sale.paidMinor! - sale.totalMinor
            : null;
    return Receipt(
      store: store,
      lines: sale.lines,
      totalMinor: sale.totalMinor,
      displayNumber: sale.displayNumber,
      createdAt: sale.createdAt,
      paidMinor: sale.paidMinor,
      changeMinor: changeMinor,
      onAccountMinor: sale.onAccountMinor,
      customerName: sale.customer?.name,
    );
  }

  /// Bottom sheet offering to print or WhatsApp the receipt for [sale].
  Future<void> _openReceiptActions(_CompletedSale sale) async {
    final receipt = await _receiptFor(sale);
    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder:
          (ctx) => SafeArea(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ListTile(
                  leading: const Icon(Icons.print_outlined),
                  title: Text(tr('receipt.print')),
                  onTap: () {
                    Navigator.pop(ctx);
                    _print(receipt);
                  },
                ),
                ListTile(
                  leading: const Icon(Icons.chat_outlined),
                  title: Text(tr('receipt.sendWhatsApp')),
                  onTap: () {
                    Navigator.pop(ctx);
                    showSendReceiptDialog(
                      context,
                      receipt: receipt,
                      phone: sale.customer?.phone,
                    );
                  },
                ),
              ],
            ),
          ),
    );
  }

  /// Ctrl+P: print the last completed sale, if there is one.
  Future<void> _printLastSale() async {
    final sale = _lastSale;
    if (sale == null) {
      _toast(tr('register.noRecentSale'));
      return;
    }
    final receipt = await _receiptFor(sale);
    if (!mounted) return;
    await _print(receipt);
  }

  /// Print [receipt], surfacing whatever goes wrong instead of failing
  /// silently (the browser print path can no-op or throw on web).
  Future<void> _print(Receipt receipt) async {
    try {
      final printed = await ReceiptService.instance.printReceipt(receipt);
      if (!printed) _toast(tr('register.openedPdf'));
    } catch (e) {
      _toast(tr('register.printFailed', {'error': '$e'}));
    }
  }

  /// Show per-line and cart-wide margins for the active cart.
  void _showMargins(Cart cart) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (_) => _CartDetailSheet(cart: cart),
    );
  }
}

/// Number keycap badge on the top 1–9 search results. Highlights in primary
/// tint when plain 1–9 selection is active (focus outside the search field).
class _ResultShortcutBadge extends StatelessWidget {
  const _ResultShortcutBadge({
    required this.number,
    required this.directActive,
  });

  final int number;
  final bool directActive;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Tooltip(
      message: directActive ? '$number' : 'Alt+$number',
      child: Container(
        width: 22,
        height: 20,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color:
              directActive
                  ? scheme.primaryContainer
                  : scheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(4),
          border: Border.all(
            color:
                directActive
                    ? scheme.primary.withValues(alpha: 0.45)
                    : scheme.outlineVariant,
          ),
        ),
        child: Text(
          '$number',
          style: TextStyle(
            fontSize: 11,
            fontFamily: 'monospace',
            fontWeight: FontWeight.bold,
            color:
                directActive
                    ? scheme.onPrimaryContainer
                    : scheme.onSurfaceVariant,
          ),
        ),
      ),
    );
  }
}

/// The online/offline + pending-queue indicator.
///
/// Renders as a compact pill inside the app bar on wide screens (reclaiming the
/// extra status-strip row on compact laptops), or a thin strip beneath the app
/// bar on narrow viewports. Tapping when orders are queued opens a read-only
/// overview of saved offline sales and lets the cashier trigger an immediate
/// retry.
class _StatusBar extends StatelessWidget {
  const _StatusBar({
    required this.connectivity,
    required this.sync,
    this.compactPill = false,
  });

  final ConnectivityService connectivity;
  final SyncService sync;
  final bool compactPill;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: Listenable.merge([connectivity, sync]),
      builder: (context, _) {
        final online = connectivity.isOnline;
        final pending = sync.pendingCount;
        final failed = sync.failedCount;
        final color =
            failed > 0
                ? Colors.red.shade700
                : online
                ? Colors.green.shade700
                : Colors.orange.shade800;
        final parts = <String>[
          online ? tr('register.onlineMode') : tr('register.offlineMode'),
          if (pending > 0)
            failed > 0
                ? tr('register.pendingQueuedNeedsAttention', {
                  'count': pending,
                  'failed': failed,
                })
                : tr('register.pendingQueued', {'count': pending}),
        ];
        void openQueuedDialog() => showDialog<void>(
          context: context,
          builder: (_) => _QueuedOrdersDialog(sync: sync),
        );

        if (compactPill) {
          final pill = Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
            decoration: BoxDecoration(
              color: color,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Text(
              parts.join(' · '),
              style: const TextStyle(
                color: Colors.white,
                fontSize: 11,
                fontWeight: FontWeight.w600,
                height: 1.2,
              ),
            ),
          );
          return Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Center(
              child:
                  pending == 0
                      ? pill
                      : InkWell(
                        borderRadius: BorderRadius.circular(12),
                        onTap: openQueuedDialog,
                        child: pill,
                      ),
            ),
          );
        }

        final strip = Container(
          width: double.infinity,
          color: color,
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Text(
            parts.join('  ·  '),
            textAlign: TextAlign.center,
            style: const TextStyle(color: Colors.white, fontSize: 11),
          ),
        );
        if (pending == 0) return strip;
        return InkWell(onTap: openQueuedDialog, child: strip);
      },
    );
  }
}

/// Read-only overview of offline sales waiting in [OrderQueue], with a manual
/// retry button. Intentionally provides no delete/clear action so queued sales
/// can never be accidentally wiped.
class _QueuedOrdersDialog extends StatelessWidget {
  const _QueuedOrdersDialog({required this.sync});

  final SyncService sync;

  static String _formatCreatedAt(String iso) {
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return iso;
    String two(int n) => n.toString().padLeft(2, '0');
    return '${dt.year}-${two(dt.month)}-${two(dt.day)} '
        '${two(dt.hour)}:${two(dt.minute)}';
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: sync,
      builder: (context, _) {
        final orders = sync.queuedOrders;
        return AlertDialog(
          title: Text(
            tr('register.queuedOrdersTitle', {'count': orders.length}),
          ),
          content: SizedBox(
            width: 420,
            child:
                orders.isEmpty
                    ? Text(tr('register.queuedOrdersEmpty'))
                    : ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 340),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: orders.length,
                        separatorBuilder: (_, __) => const Divider(height: 1),
                        itemBuilder: (context, i) {
                          final order = orders[i];
                          final itemCount = order.items.fold<int>(
                            0,
                            (sum, item) =>
                                sum + ((item['qty'] as num?)?.toInt() ?? 1),
                          );
                          return ListTile(
                            dense: true,
                            contentPadding: EdgeInsets.zero,
                            leading: Icon(
                              order.hasError
                                  ? Icons.error_outline
                                  : Icons.schedule,
                              color:
                                  order.hasError
                                      ? Colors.red.shade700
                                      : Colors.orange.shade800,
                            ),
                            title: Text(
                              '${Money.format(order.totalMinor)}  ·  ${tr('register.itemCount', {'count': itemCount})}',
                              style: const TextStyle(
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            subtitle: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(_formatCreatedAt(order.createdAt)),
                                Text(
                                  order.hasError
                                      ? order.lastError!
                                      : tr('register.queuedOrderWaiting'),
                                  style: TextStyle(
                                    color:
                                        order.hasError
                                            ? Colors.red.shade700
                                            : Theme.of(context).hintColor,
                                    fontSize: 12,
                                  ),
                                ),
                              ],
                            ),
                          );
                        },
                      ),
                    ),
          ),
          actions: [
            if (orders.isNotEmpty)
              FilledButton.tonalIcon(
                icon: const Icon(Icons.sync, size: 18),
                label: Text(
                  sync.busy
                      ? tr('register.syncing')
                      : tr('register.retrySync'),
                ),
                onPressed: sync.busy ? null : () => sync.flushQueue(),
              ),
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: Text(tr('common.close')),
            ),
          ],
        );
      },
    );
  }
}

/// The left rail of open carts. Tap a tab to switch; the bottom `+` opens a
/// new cart; long-press a tab for Rename / Close.
class _CartRail extends StatelessWidget {
  const _CartRail({
    super.key,
    required this.register,
    required this.onRename,
    required this.onClose,
  });

  final Register register;
  final void Function(int index) onRename;
  final void Function(int index) onClose;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      width: 72,
      color: scheme.surfaceContainerLowest,
      // The "+" rides as the last item just below the final cart, instead of
      // being pinned to the rail's bottom edge.
      child: ListView.builder(
        padding: const EdgeInsets.all(6),
        itemCount: register.count + 1,
        itemBuilder: (context, i) {
          if (i == register.count) {
            final shortcutLabel = 'Ctrl+${_newCartShortcut.trigger.keyLabel}';
            return Tooltip(
              message: '${tr('register.newCart')} ($shortcutLabel)',
              child: SizedBox(
                width: double.infinity,
                child: OutlinedButton(
                  onPressed: register.addCart,
                  style: OutlinedButton.styleFrom(
                    elevation: 0,
                    shadowColor: Colors.transparent,
                    backgroundColor: scheme.surface,
                    foregroundColor: scheme.onSurfaceVariant,
                    side: PosTheme.borderSide(scheme),
                    shape: const RoundedRectangleBorder(
                      borderRadius: PosTheme.borderRadius,
                    ),
                    minimumSize: const Size(0, 42),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 6,
                    ),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.add, size: 16),
                      const SizedBox(height: 1),
                      Text(
                        shortcutLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 10.5,
                          fontFamily: 'monospace',
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            );
          }
          final cart = register.carts[i];
          final selected = i == register.activeIndex;
          final n = cart.lines.length;
          return Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Material(
              color: selected ? PosTheme.activeFill(scheme) : scheme.surface,
              shape: PosTheme.outlinedShape(scheme, active: selected),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                onTap: () => register.select(i),
                onLongPress: () => onRename(i), // touch shortcut to rename
                child: Padding(
                  padding: EdgeInsets.fromLTRB(
                    4,
                    selected ? 2 : 8,
                    4,
                    selected ? 6 : 8,
                  ),
                  child: Column(
                    children: [
                      // The ⋮ menu lives only on the active cart — left-click
                      // works everywhere (touch, mouse), unlike right-click/
                      // long-press.
                      if (selected)
                        SizedBox(
                          height: 18,
                          child: Align(
                            alignment: Alignment.centerRight,
                            child: SizedBox(
                              width: 20,
                              height: 18,
                              child: PopupMenuButton<String>(
                                padding: EdgeInsets.zero,
                                iconSize: 15,
                                tooltip: '',
                                style: IconButton.styleFrom(
                                  minimumSize: const Size(18, 18),
                                  padding: EdgeInsets.zero,
                                  tapTargetSize:
                                      MaterialTapTargetSize.shrinkWrap,
                                ),
                                icon: const Icon(Icons.more_vert),
                                onSelected: (choice) {
                                  if (choice == 'rename') onRename(i);
                                  if (choice == 'close') onClose(i);
                                },
                                itemBuilder:
                                    (_) => [
                                      PopupMenuItem(
                                        value: 'rename',
                                        child: Text(tr('register.rename')),
                                      ),
                                      PopupMenuItem(
                                        value: 'close',
                                        child: Text(tr('common.close')),
                                      ),
                                    ],
                              ),
                            ),
                          ),
                        ),
                      Text(
                        register.labelFor(i),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight:
                              selected ? FontWeight.w700 : FontWeight.w500,
                          color:
                              selected
                                  ? scheme.onPrimaryContainer
                                  : scheme.onSurface,
                        ),
                      ),
                      if (n > 0)
                        Padding(
                          padding: const EdgeInsets.only(top: 1),
                          child: Text(
                            tr('register.itemCount', {'count': n}),
                            style: TextStyle(
                              fontSize: 10,
                              color:
                                  selected
                                      ? scheme.onPrimaryContainer.withValues(
                                        alpha: 0.8,
                                      )
                                      : scheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

/// A single editable cart line: name, unit price, qty stepper, line total.
class _CartLineTile extends StatelessWidget {
  const _CartLineTile({required this.cart, required this.line});

  final Cart cart;
  final CartLine line;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final overridden = line.overridePriceMinor != null;
    final stepperStyle = IconButton.styleFrom(
      minimumSize: const Size(24, 24),
      padding: EdgeInsets.zero,
      shape: const RoundedRectangleBorder(),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    );
    const stepperConstraints = BoxConstraints(minWidth: 24, minHeight: 24);

    return InkWell(
      onTap: () => _edit(context),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              line.clerkName,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w500,
                height: 1.25,
              ),
            ),
            // A renamed line keeps its catalog name visible underneath, so the
            // cashier can still tell which product it actually is.
            if (line.hasCustomName)
              Padding(
                padding: const EdgeInsets.only(top: 1),
                child: Text(
                  line.internalName,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontStyle: FontStyle.italic,
                    color: theme.hintColor,
                    height: 1.2,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            const SizedBox(height: 3),
            Row(
              children: [
                if (overridden || line.hasCustomName) ...[
                  Icon(Icons.edit, size: 12, color: theme.hintColor),
                  const SizedBox(width: 3),
                ],
                Expanded(
                  child: Text(
                    '${Money.format(line.unitPriceMinor)} ${tr('register.each')}'
                    '${line.discountMinor > 0 ? '  −${Money.format(line.discountMinor)}' : ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Container(
                  decoration: BoxDecoration(
                    color: scheme.surface,
                    border: Border.all(color: scheme.outlineVariant),
                    borderRadius: PosTheme.borderRadius,
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        icon: const Icon(Icons.remove),
                        iconSize: 14,
                        padding: EdgeInsets.zero,
                        constraints: stepperConstraints,
                        style: stepperStyle,
                        onPressed: () => cart.setQty(line, line.qty - 1),
                      ),
                      Container(
                        width: 1,
                        height: 16,
                        color: scheme.outlineVariant,
                      ),
                      ConstrainedBox(
                        constraints: const BoxConstraints(minWidth: 24),
                        child: Text(
                          '${line.qty}',
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      Container(
                        width: 1,
                        height: 16,
                        color: scheme.outlineVariant,
                      ),
                      IconButton(
                        icon: const Icon(Icons.add),
                        iconSize: 14,
                        padding: EdgeInsets.zero,
                        constraints: stepperConstraints,
                        style: stepperStyle,
                        onPressed: () => cart.setQty(line, line.qty + 1),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                ConstrainedBox(
                  constraints: const BoxConstraints(minWidth: 68),
                  child: Text(
                    Money.format(line.lineTotalMinor),
                    textAlign: TextAlign.right,
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.bold,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// Edit dialog reached by tapping the line: rename the item for this order
  /// only (a remark/memo — never written back to the catalog), override the
  /// unit price (0 is valid — a bonus / free item) and set an exact quantity.
  /// "Reset price" drops the override, reverting to the base price; "Reset
  /// name" clears the remark back to the catalog name. Prefilled with plain
  /// (non-grouped) numbers so they parse back cleanly.
  Future<void> _edit(BuildContext context) async {
    final nameController = TextEditingController(
      text: line.hasCustomName ? line.customName : '',
    );
    final priceController = TextEditingController(
      text: Money.format(line.unitPriceMinor),
    );
    final qtyController = TextEditingController(text: '${line.qty}');
    final action = await showDialog<String>(
      context: context,
      builder:
          (ctx) => AlertDialog(
            title: Text(line.clerkName),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: nameController,
                  textCapitalization: TextCapitalization.sentences,
                  onSubmitted: (_) => Navigator.pop(ctx, 'save'),
                  decoration: InputDecoration(
                    labelText: tr('register.lineName'),
                    hintText: line.internalName,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: priceController,
                  autofocus: true,
                  keyboardType: TextInputType.number,
                  inputFormatters: [ThousandsSeparatorInputFormatter()],
                  onSubmitted: (_) => Navigator.pop(ctx, 'save'),
                  decoration: InputDecoration(
                    labelText: tr('register.unitPrice'),
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 8),
                // Live cost/margin preview so the price can be tuned to a target
                // margin without leaving the dialog.
                ValueListenableBuilder<TextEditingValue>(
                  valueListenable: priceController,
                  builder: (ctx, value, _) {
                    final price = Money.parse(value.text);
                    final cost = line.unitCostForPrice(price);
                    final margin = price - cost;
                    final pct =
                        price == 0
                            ? '—'
                            : '${(margin / price * 100).toStringAsFixed(0)}%';
                    final scheme = Theme.of(ctx).colorScheme;
                    return Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        '${tr('register.costValue', {'value': Money.format(cost)})}'
                        '   ·   '
                        '${tr('register.marginValue', {'value': Money.format(margin)})}'
                        ' ($pct)',
                        style: TextStyle(
                          fontSize: 12,
                          color:
                              margin < 0
                                  ? scheme.error
                                  : scheme.onSurfaceVariant,
                        ),
                      ),
                    );
                  },
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: qtyController,
                  keyboardType: TextInputType.number,
                  onSubmitted: (_) => Navigator.pop(ctx, 'save'),
                  decoration: InputDecoration(
                    labelText: tr('register.quantity'),
                    border: const OutlineInputBorder(),
                  ),
                ),
              ],
            ),
            actions: [
              // Open-price lines have no base price to revert to, so no reset.
              if (line.overridePriceMinor != null &&
                  line.product.kind != 'open_price')
                TextButton(
                  onPressed: () => Navigator.pop(ctx, 'reset'),
                  child: Text(tr('register.resetPrice')),
                ),
              if (line.hasCustomName)
                TextButton(
                  onPressed: () => Navigator.pop(ctx, 'resetName'),
                  child: Text(tr('register.resetLineName')),
                ),
              TextButton(
                onPressed: () => Navigator.pop(ctx, null),
                child: Text(tr('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, 'save'),
                child: Text(tr('common.save')),
              ),
            ],
          ),
    );
    if (action == null) return;
    final qty = int.tryParse(qtyController.text.trim()) ?? line.qty;
    if (qty <= 0) {
      cart.setQty(line, qty); // 0 or less removes the line
      return;
    }
    if (action == 'resetName') {
      cart.setCustomName(line, null);
    } else {
      // A blank field keeps the catalog name — only a non-blank entry becomes
      // a per-line remark. Skip a no-op entry so it doesn't dirty the line.
      final nameText = nameController.text;
      if (nameText.trim() != (line.customName ?? '')) {
        cart.setCustomName(line, nameText);
      }
    }
    if (action == 'reset') {
      cart.setPrice(line, null);
    } else {
      // A blank field keeps the current price — only an explicit "0" makes
      // the line free. Skip a no-op entry so it doesn't become an override.
      final text = priceController.text.trim();
      final price = text.isEmpty ? line.unitPriceMinor : Money.parse(text);
      if (price != line.unitPriceMinor) cart.setPrice(line, price);
    }
    cart.setQty(line, qty);
  }
}

/// Bottom sheet for choosing which variant of a multi-variant product.
/// Searchable and scrollable, so products with dozens of variants don't
/// A read-only breakdown of the active cart: each line's revenue, cost and
/// margin, plus the cart-wide totals at the foot. Opened from the Total row.
class _CartDetailSheet extends StatelessWidget {
  const _CartDetailSheet({required this.cart});

  final Cart cart;

  static String _pct(double? fraction) =>
      fraction == null ? '—' : '${(fraction * 100).toStringAsFixed(0)}%';

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                tr('register.cartDetail'),
                style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
              ),
            ),
          ),
          Flexible(
            child: ListView.separated(
              shrinkWrap: true,
              itemCount: cart.lines.length,
              separatorBuilder: (_, __) => const Divider(height: 1),
              itemBuilder: (context, i) {
                final line = cart.lines[i];
                final negative = line.lineMarginMinor < 0;
                return ListTile(
                  dense: true,
                  title: Text('${line.clerkName}  ×${line.qty}'),
                  subtitle: Text(
                    '${tr('register.revenueValue', {'value': Money.format(line.lineTotalMinor)})}'
                    '   ·   ${tr('register.costValue', {'value': Money.format(line.lineCostMinor)})}\n'
                    '${tr('register.eachMarginValue', {'value': Money.format(line.unitMarginMinor)})}'
                    '   (${_pct(line.unitMarginFraction)})',
                    style: TextStyle(color: scheme.onSurfaceVariant),
                  ),
                  isThreeLine: true,
                  trailing: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Text(
                        Money.format(line.lineMarginMinor),
                        style: TextStyle(
                          fontWeight: FontWeight.bold,
                          color: negative ? scheme.error : null,
                        ),
                      ),
                      Text(
                        _pct(line.marginFraction),
                        style: TextStyle(
                          fontSize: 12,
                          color:
                              negative ? scheme.error : scheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
          ),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              children: [
                _summaryRow(
                  context,
                  tr('register.revenue'),
                  Money.format(cart.totalMinor),
                ),
                const SizedBox(height: 4),
                _summaryRow(
                  context,
                  tr('register.cost'),
                  Money.format(cart.totalCostMinor),
                ),
                const SizedBox(height: 8),
                _summaryRow(
                  context,
                  tr('register.margin'),
                  '${Money.format(cart.totalMarginMinor)}'
                  '   (${_pct(cart.marginFraction)})',
                  emphasize: true,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _summaryRow(
    BuildContext context,
    String label,
    String value, {
    bool emphasize = false,
  }) {
    final style =
        emphasize
            ? const TextStyle(fontSize: 18, fontWeight: FontWeight.bold)
            : const TextStyle(fontSize: 15);
    return Row(
      children: [
        Text(label, style: style),
        const Spacer(),
        Text(value, style: style),
      ],
    );
  }
}

/// Confirms the sale total and submits it (online, or queued when offline).
class _CheckoutDialog extends StatefulWidget {
  const _CheckoutDialog({required this.cart, required this.session});

  final Cart cart;
  final PosSession session;

  @override
  State<_CheckoutDialog> createState() => _CheckoutDialogState();
}

class _CheckoutDialogState extends State<_CheckoutDialog> {
  final _tendered = TextEditingController();
  late final String _clientOrderId =
      DateTime.now().microsecondsSinceEpoch.toString();
  Customer? _customer;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _tendered.dispose();
    super.dispose();
  }

  /// Signed cash balance: tendered − total. Positive is change owed back to the
  /// customer; negative is how much they still need to hand over.
  num get _balanceMinor => Money.parse(_tendered.text) - widget.cart.totalMinor;

  Future<void> _pickCustomer() async {
    final picked = await showModalBottomSheet<Customer>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => const _CustomerPicker(),
    );
    // A sheet dismiss returns null (keep the current choice); the "Walk-in"
    // entry returns the sentinel below to actively clear it.
    if (picked == null) return;
    setState(() => _customer = identical(picked, _walkIn) ? null : picked);
  }

  Future<void> _submit({required bool onAccount}) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final tendered = Money.parse(_tendered.text);
      final total = widget.cart.totalMinor;
      // Change isn't a payment — record only the cash applied to the sale.
      final applied = tendered > total ? total : tendered;
      final result = await SyncService.instance.submitOrder(
        posSessionId: widget.session.id,
        customerId: _customer?.id,
        items: widget.cart.toOrderItemsInput(),
        payments: [
          if (applied > 0) {'method': 'cash', 'amountMinor': applied},
        ],
        totalMinor: total,
        // Verify credit limits live against the server before granting credit.
        queueWhenOffline: !onAccount,
        clientOrderId: _clientOrderId,
      );
      if (mounted) {
        Navigator.pop(
          context,
          _CheckoutOutcome(
            result: result,
            customer: _customer,
            paidMinor: tendered > 0 ? tendered : null,
            onAccountMinor: onAccount ? total - applied : null,
          ),
        );
      }
    } on GraphQLAppException catch (e) {
      setState(() {
        if (onAccount && e.isNetworkError) {
          _error = tr('register.onAccountNeedsConnection');
        } else if (e.message.contains('CREDIT_LIMIT_EXCEEDED')) {
          _error = tr('register.creditLimitExceeded');
        } else {
          _error = e.message;
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(tr('register.chargeTitle')),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: _busy ? null : _pickCustomer,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(
                children: [
                  const Icon(Icons.person_outline, size: 20),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      _customer?.name ?? tr('register.walkInCustomer'),
                      style: TextStyle(
                        color:
                            _customer == null
                                ? Theme.of(context).hintColor
                                : null,
                      ),
                    ),
                  ),
                  Text(
                    _customer == null
                        ? tr('register.add')
                        : tr('register.change'),
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.primary,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_customer != null)
            Padding(
              padding: const EdgeInsets.only(left: 28),
              child: Text(
                '${tr('register.balance', {'value': Money.format(_customer!.balanceMinor)})}'
                '${_customer!.creditLimitMinor != null ? '  ·  ${tr('register.creditLimit', {'value': Money.format(_customer!.creditLimitMinor!)})}' : ''}',
                style: TextStyle(
                  fontSize: 12,
                  color: Theme.of(context).hintColor,
                ),
              ),
            ),
          const Divider(),
          Row(
            children: [
              Text(tr('register.totalDue')),
              const Spacer(),
              Text(
                Money.format(widget.cart.totalMinor),
                style: const TextStyle(
                  fontSize: 20,
                  fontWeight: FontWeight.bold,
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _tendered,
            autofocus: true,
            keyboardType: TextInputType.number,
            inputFormatters: [ThousandsSeparatorInputFormatter()],
            onChanged: (_) => setState(() {}),
            // Enter completes the sale, so the cashier never has to reach for
            // the mouse after counting cash. Same gate as the button: only
            // when the tendered cash covers the total.
            onSubmitted: (_) {
              if (!_busy && _balanceMinor >= 0) _submit(onAccount: false);
            },
            decoration: InputDecoration(
              labelText: tr('register.cashTendered'),
              border: const OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 8),
          Builder(
            builder: (context) {
              final balance = _balanceMinor;
              final settled = balance >= 0;
              final color =
                  settled
                      ? Theme.of(context).colorScheme.primary
                      : Theme.of(context).colorScheme.error;
              return Row(
                children: [
                  Text(
                    settled
                        ? tr('register.changeLabel')
                        : tr('register.stillDue'),
                  ),
                  const Spacer(),
                  Text(
                    Money.format(balance),
                    style: TextStyle(fontWeight: FontWeight.bold, color: color),
                  ),
                ],
              );
            },
          ),
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, style: const TextStyle(color: Colors.red)),
          ],
        ],
      ),
      actions: [
        TextButton(
          onPressed: _busy ? null : () => Navigator.pop(context),
          child: Text(tr('common.cancel')),
        ),
        // Under-tendered with a customer attached: the remainder can go on
        // their account (the server posts a sale_on_account ledger entry and
        // enforces the credit limit). Walk-ins must pay in full.
        if (_customer != null && _balanceMinor < 0)
          FilledButton.tonal(
            onPressed: _busy ? null : () => _submit(onAccount: true),
            child:
                _busy
                    ? const SizedBox(
                      height: 18,
                      width: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                    : Text(
                      tr('register.putOnAccount', {
                        'amount': Money.format(-_balanceMinor),
                      }),
                    ),
          ),
        FilledButton(
          onPressed:
              _busy || _balanceMinor < 0
                  ? null
                  : () => _submit(onAccount: false),
          child:
              _busy && _balanceMinor >= 0
                  ? const SizedBox(
                    height: 18,
                    width: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                  : Text(tr('register.completeSale')),
        ),
      ],
    );
  }
}

/// A confirmed sale's receipt data, retained so it can be printed (Ctrl+P) or
/// WhatsApp'd after the cart that produced it is cleared.
class _CompletedSale {
  _CompletedSale({
    required this.displayNumber,
    required this.lines,
    required this.totalMinor,
    required this.paidMinor,
    required this.onAccountMinor,
    required this.customer,
    required this.createdAt,
  });

  final String? displayNumber;
  final List<ReceiptLine> lines;
  final num totalMinor;
  final num? paidMinor;
  final num? onAccountMinor;
  final Customer? customer;
  final DateTime createdAt;
}

/// What a completed (or queued) checkout hands back: the submit result, the
/// attached customer (if any) and the cash tendered, so the register can offer
/// a receipt afterwards.
class _CheckoutOutcome {
  _CheckoutOutcome({
    required this.result,
    required this.customer,
    required this.paidMinor,
    required this.onAccountMinor,
  });

  final SubmitResult result;
  final Customer? customer;
  final num? paidMinor;

  /// The remainder charged to the customer's account; null when paid in full.
  final num? onAccountMinor;
}

/// The "Walk-in customer" sentinel the picker returns to clear an attached
/// customer (distinct from a null dismiss, which keeps the current choice).
final _walkIn = const Customer(id: '', name: 'Walk-in customer');

/// Searches active customers by name or phone so the cashier can attach one to
/// the sale. Returns the chosen [Customer], [_walkIn] to clear, or null on
/// dismiss. Online-only — needs the API, like the rest of checkout.
class _CustomerPicker extends StatefulWidget {
  const _CustomerPicker();

  @override
  State<_CustomerPicker> createState() => _CustomerPickerState();
}

class _CustomerPickerState extends State<_CustomerPicker> {
  final _controller = TextEditingController();
  Timer? _debounce;
  String _query = '';
  late Future<List<Customer>> _future = _search('');

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    super.dispose();
  }

  Future<List<Customer>> _search(String term) async {
    final data = await GraphQLService.instance.query(
      Ops.posCustomerSearch,
      variables: {'search': term.isEmpty ? null : term, 'limit': 30},
    );
    return (data['posCustomerSearch'] as List<dynamic>)
        .map((c) => Customer.fromJson(c as Map<String, dynamic>))
        .toList();
  }

  void _onChanged(String text) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 250), () {
      setState(() {
        _query = text;
        _future = _search(text.trim());
      });
    });
  }

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    return Padding(
      padding: EdgeInsets.fromLTRB(16, 0, 16, 16 + bottomInset),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          TextField(
            controller: _controller,
            autofocus: true,
            onChanged: _onChanged,
            decoration: InputDecoration(
              prefixIcon: const Icon(Icons.search),
              hintText: tr('register.searchCustomerHint'),
              border: const OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 8),
          ListTile(
            leading: const Icon(Icons.person_off_outlined),
            title: Text(tr('register.walkInNoCustomer')),
            onTap: () => Navigator.pop(context, _walkIn),
          ),
          const Divider(height: 1),
          SizedBox(
            height: 280,
            child: FutureBuilder<List<Customer>>(
              future: _future,
              builder: (context, snapshot) {
                if (snapshot.connectionState != ConnectionState.done) {
                  return const Center(child: CircularProgressIndicator());
                }
                if (snapshot.hasError) {
                  return Center(child: Text(describeError(snapshot.error!)));
                }
                final results = snapshot.data!;
                if (results.isEmpty) {
                  return Center(
                    child: Text(
                      _query.isEmpty
                          ? tr('register.noCustomers')
                          : tr('register.noMatchingCustomers'),
                    ),
                  );
                }
                return ListView.separated(
                  itemCount: results.length,
                  separatorBuilder: (_, __) => const Divider(height: 1),
                  itemBuilder: (context, i) {
                    final c = results[i];
                    return ListTile(
                      title: Text(c.name),
                      subtitle: c.hasPhone ? Text(c.phone!) : null,
                      trailing:
                          c.hasPhone
                              ? const Icon(Icons.chat_outlined, size: 18)
                              : null,
                      onTap: () => Navigator.pop(context, c),
                    );
                  },
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}
