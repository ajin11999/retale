import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// A sale rung while the API was unreachable, awaiting submission.
///
/// It references a real server [posSessionId] — a session is always opened
/// while online, so queued orders attach to a valid session once flushed.
class QueuedOrder {
  QueuedOrder({
    required this.localId,
    required this.posSessionId,
    required this.customerId,
    required this.items,
    required this.payments,
    required this.createdAt,
    required this.totalMinor,
    this.lastError,
    this.lastErrorCode,
    this.lastAttemptAt,
    this.attempts = 0,
  });

  final String localId;
  final String posSessionId;
  final String? customerId;
  final List<Map<String, dynamic>> items;
  final List<Map<String, dynamic>> payments;
  final String createdAt;
  final num totalMinor;
  final String? lastError;
  final String? lastErrorCode;
  final String? lastAttemptAt;
  final int attempts;

  bool get hasError => lastError != null && lastError!.isNotEmpty;

  QueuedOrder copyWith({
    String? lastError,
    String? lastErrorCode,
    String? lastAttemptAt,
    int? attempts,
    bool clearError = false,
  }) => QueuedOrder(
    localId: localId,
    posSessionId: posSessionId,
    customerId: customerId,
    items: items,
    payments: payments,
    createdAt: createdAt,
    totalMinor: totalMinor,
    lastError: clearError ? null : (lastError ?? this.lastError),
    lastErrorCode: clearError ? null : (lastErrorCode ?? this.lastErrorCode),
    lastAttemptAt: clearError ? null : (lastAttemptAt ?? this.lastAttemptAt),
    attempts: attempts ?? this.attempts,
  );

  Map<String, dynamic> toJson() => {
    'localId': localId,
    'posSessionId': posSessionId,
    'customerId': customerId,
    'items': items,
    'payments': payments,
    'createdAt': createdAt,
    'totalMinor': totalMinor,
    if (lastError != null) 'lastError': lastError,
    if (lastErrorCode != null) 'lastErrorCode': lastErrorCode,
    if (lastAttemptAt != null) 'lastAttemptAt': lastAttemptAt,
    if (attempts > 0) 'attempts': attempts,
  };

  factory QueuedOrder.fromJson(Map<String, dynamic> j) => QueuedOrder(
    localId: j['localId'] as String,
    posSessionId: j['posSessionId'] as String,
    customerId: j['customerId'] as String?,
    items:
        (j['items'] as List<dynamic>)
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList(),
    payments:
        (j['payments'] as List<dynamic>)
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList(),
    createdAt: j['createdAt'] as String,
    totalMinor: j['totalMinor'] as num,
    lastError: j['lastError'] as String?,
    lastErrorCode: j['lastErrorCode'] as String?,
    lastAttemptAt: j['lastAttemptAt'] as String?,
    attempts: (j['attempts'] as num?)?.toInt() ?? 0,
  );
}

/// Durable FIFO queue of unsent orders.
///
/// Stored as a JSON string in shared_preferences so it survives a restart and
/// works uniformly on Windows, Linux and web.
class OrderQueue {
  OrderQueue._();
  static final OrderQueue instance = OrderQueue._();

  static const _key = 'order_queue';
  static const _corruptBackupKey = 'order_queue_corrupt_backup';

  List<QueuedOrder> _orders = [];
  List<QueuedOrder> get all => List.unmodifiable(_orders);
  int get length => _orders.length;
  int get failedCount => _orders.where((o) => o.hasError).length;
  bool get isEmpty => _orders.isEmpty;

  // Serialize persistence writes so concurrent enqueue/remove/recordFailure
  // calls can never overwrite a newer queue snapshot with a slower earlier one.
  String? _pendingJson;
  Future<void>? _writeInFlight;

  Future<void> load() async {
    final inFlight = _writeInFlight;
    if (inFlight != null) await inFlight;
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null) {
      _orders = [];
      return;
    }
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List<dynamic>) {
        await prefs.setString(_corruptBackupKey, raw);
        _orders = [];
        return;
      }
      final loaded = <QueuedOrder>[];
      final badEntries = <Object?>[];
      for (final entry in decoded) {
        try {
          loaded.add(
            QueuedOrder.fromJson(Map<String, dynamic>.from(entry as Map)),
          );
        } catch (_) {
          badEntries.add(entry);
        }
      }
      if (badEntries.isNotEmpty) {
        await prefs.setString(_corruptBackupKey, raw);
      }
      _orders = loaded;
    } catch (_) {
      // Preserve the raw unparseable payload under a backup key so nothing is
      // silently destroyed if storage was somehow corrupted.
      await prefs.setString(_corruptBackupKey, raw);
      _orders = [];
    }
  }

  Future<void> _persist() {
    _pendingJson = jsonEncode(_orders.map((o) => o.toJson()).toList());
    final existing = _writeInFlight;
    if (existing != null) return existing;
    final future = _drainWrites();
    _writeInFlight = future;
    return future.whenComplete(() => _writeInFlight = null);
  }

  Future<void> _drainWrites() async {
    final prefs = await SharedPreferences.getInstance();
    while (_pendingJson != null) {
      final json = _pendingJson!;
      _pendingJson = null;
      await prefs.setString(_key, json);
    }
  }

  Future<void> enqueue(QueuedOrder order) async {
    if (_orders.any((o) => o.localId == order.localId)) return;
    _orders.add(order);
    await _persist();
  }

  /// Remove [order] after the server has confirmed it.
  Future<void> remove(QueuedOrder order) async {
    final before = _orders.length;
    _orders.removeWhere((o) => o.localId == order.localId);
    if (_orders.length == before) return;
    await _persist();
  }

  /// Record the latest server rejection on a queued order without removing it.
  Future<void> recordFailure(
    String localId, {
    required String error,
    String? code,
  }) async {
    final index = _orders.indexWhere((o) => o.localId == localId);
    if (index == -1) return;
    final current = _orders[index];
    final unchanged =
        current.attempts > 0 &&
        current.lastError == error &&
        current.lastErrorCode == code;
    _orders[index] = current.copyWith(
      lastError: error,
      lastErrorCode: code,
      lastAttemptAt: DateTime.now().toIso8601String(),
      attempts: current.attempts + 1,
    );
    if (!unchanged) {
      await _persist();
    }
  }
}
