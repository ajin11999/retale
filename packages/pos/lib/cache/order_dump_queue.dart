import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// A single Order Dump line captured while the API was unreachable.
class QueuedOrderDump {
  const QueuedOrderDump({
    required this.clientDumpId,
    required this.posId,
    required this.rawText,
    required this.capturedAt,
  });

  final String clientDumpId;
  final String posId;
  final String rawText;
  final String capturedAt;

  Map<String, dynamic> toJson() => {
    'clientDumpId': clientDumpId,
    'posId': posId,
    'rawText': rawText,
    'capturedAt': capturedAt,
  };

  factory QueuedOrderDump.fromJson(Map<String, dynamic> j) => QueuedOrderDump(
    clientDumpId: j['clientDumpId'] as String,
    posId: (j['posId'] as String?) ?? '',
    rawText: j['rawText'] as String,
    capturedAt: j['capturedAt'] as String,
  );
}

/// Durable FIFO queue of unsent Order Dump lines, persisted in SharedPreferences.
class OrderDumpQueue {
  OrderDumpQueue._();
  static final OrderDumpQueue instance = OrderDumpQueue._();

  static const _key = 'order_dump_queue';

  List<QueuedOrderDump> _dumps = [];
  List<QueuedOrderDump> get all => List.unmodifiable(_dumps);
  int get length => _dumps.length;
  bool get isEmpty => _dumps.isEmpty;

  String? _pendingJson;
  Future<void>? _writeInFlight;

  Future<void> load() async {
    final inFlight = _writeInFlight;
    if (inFlight != null) await inFlight;
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null) {
      _dumps = [];
      return;
    }
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List<dynamic>) {
        _dumps = [];
        return;
      }
      final loaded = <QueuedOrderDump>[];
      for (final entry in decoded) {
        try {
          loaded.add(
            QueuedOrderDump.fromJson(Map<String, dynamic>.from(entry as Map)),
          );
        } catch (_) {}
      }
      _dumps = loaded;
    } catch (_) {
      _dumps = [];
    }
  }

  Future<void> _persist() {
    _pendingJson = jsonEncode(_dumps.map((d) => d.toJson()).toList());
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

  Future<void> enqueueAll(Iterable<QueuedOrderDump> entries) async {
    var changed = false;
    for (final entry in entries) {
      if (_dumps.any((d) => d.clientDumpId == entry.clientDumpId)) continue;
      _dumps.add(entry);
      changed = true;
    }
    if (changed) await _persist();
  }

  Future<void> removeIds(Set<String> clientDumpIds) async {
    if (clientDumpIds.isEmpty) return;
    final before = _dumps.length;
    _dumps.removeWhere((d) => clientDumpIds.contains(d.clientDumpId));
    if (_dumps.length != before) {
      await _persist();
    }
  }
}
