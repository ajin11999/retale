import 'dart:async';

import 'package:flutter/foundation.dart';

import '../auth/auth_service.dart';
import '../cache/order_dump_queue.dart';
import '../cache/order_queue.dart';
import '../cache/product_cache.dart';
import '../graphql/graphql_service.dart';
import '../graphql/operations.dart';
import '../models/product.dart';

/// Outcome of submitting a sale.
enum SubmitStatus { confirmed, queued }

class SubmitResult {
  SubmitResult(this.status, {this.displayNumber});
  final SubmitStatus status;

  /// Server-assigned order number — only set when [status] is confirmed.
  final String? displayNumber;
}

/// Coordinates the offline layer: warms the product cache, submits orders
/// (queueing them when the API is unreachable) and flushes the queue.
///
/// Queued offline sales are NEVER wiped on logout, session expiry, or server
/// errors — an order is only removed from [OrderQueue] after the server
/// confirms `createPosOrder`.
class SyncService extends ChangeNotifier {
  SyncService._() {
    AuthService.instance.addListener(_onAuthChanged);
  }
  static final SyncService instance = SyncService._();

  final _gql = GraphQLService.instance;
  final _cache = ProductCache.instance;
  final _queue = OrderQueue.instance;
  final _dumpQueue = OrderDumpQueue.instance;

  bool get _hasPendingWork => !_queue.isEmpty || !_dumpQueue.isEmpty;

  static const _authStopCodes = {'UNAUTHENTICATED', 'SESSION_INVALID'};
  static const _permissionStopCodes = {
    'FORBIDDEN',
    'TWO_FACTOR_SETUP_REQUIRED',
  };

  /// Returns true when the clerk is authenticated and allowed to flush queued
  /// orders. Defaults to [AuthService.instance.isAuthenticated]; overridable in
  /// tests.
  bool Function() isAuthenticated = () => AuthService.instance.isAuthenticated;

  /// Called if `flushQueue` receives `UNAUTHENTICATED` while still signed in
  /// (e.g. client clock skew caused an access token to expire early). Defaults
  /// to rotating the refresh token via [AuthService.instance.refresh].
  Future<void> Function() onUnauthenticated = () async {
    await AuthService.instance.refresh();
  };

  bool _busy = false;
  bool get busy => _busy;
  int get pendingCount => _queue.length;
  int get pendingDumpCount => _dumpQueue.length;
  int get failedCount => _queue.failedCount;
  List<QueuedOrder> get queuedOrders => _queue.all;
  bool get isRetryTimerActive => _retryTimer != null;

  /// Background retry loop. Connectivity events are link-level only and on web
  /// (PWA) are unreliable — and orders are queued on *any* network failure,
  /// including the API being unreachable while the link stays up. So a link
  /// "return" event may never fire. This timer is the real safety net: while
  /// authenticated and orders are pending, it keeps attempting a flush until
  /// the queue drains.
  Timer? _retryTimer;
  static const _retryInterval = Duration(seconds: 15);

  /// Kick the background retry loop for orders restored from disk at startup
  /// (only when authenticated). Call once after [OrderQueue.load].
  void start() {
    if (isAuthenticated()) {
      _scheduleRetries();
    } else {
      _stopRetries();
    }
  }

  /// Stop the background retry loop without touching any queued orders.
  void stop() => _stopRetries();

  void _onAuthChanged() {
    if (!isAuthenticated()) {
      _stopRetries();
      notifyListeners();
      return;
    }
    notifyListeners();
    if (_hasPendingWork) {
      _scheduleRetries();
      unawaited(flushQueue());
    }
  }

  void _scheduleRetries() {
    if (_retryTimer != null || !_hasPendingWork || !isAuthenticated()) return;
    _retryTimer = Timer.periodic(_retryInterval, (_) => flushQueue());
  }

  void _stopRetries() {
    _retryTimer?.cancel();
    _retryTimer = null;
  }

  /// Pull the whole active catalog into the offline cache.
  Future<void> refreshCatalog() async {
    _setBusy(true);
    try {
      final data = await _gql.query(Ops.products);
      final products = (data['products'] as List<dynamic>)
          .map((p) => Product.fromJson(p as Map<String, dynamic>))
          .toList();
      await _cache.replaceAll(products);
    } finally {
      _setBusy(false);
    }
  }

  final _inFlightLocalIds = <String>{};

  /// Submit a sale. Tries the API first; on a network failure the order is
  /// queued durably and [SubmitStatus.queued] is returned.
  ///
  /// Pass [queueWhenOffline] false for on-account sales so credit limits are
  /// verified live against the server before granting credit.
  Future<SubmitResult> submitOrder({
    required String posSessionId,
    String? customerId,
    required List<Map<String, dynamic>> items,
    required List<Map<String, dynamic>> payments,
    required num totalMinor,
    bool queueWhenOffline = true,
    String? clientOrderId,
  }) async {
    final orderId = (clientOrderId != null && clientOrderId.isNotEmpty)
        ? clientOrderId
        : DateTime.now().microsecondsSinceEpoch.toString();

    if (_inFlightLocalIds.contains(orderId)) {
      // Already submitting this exact client order ID over the network — skip duplicate call.
      return SubmitResult(SubmitStatus.queued);
    }

    _inFlightLocalIds.add(orderId);
    try {
      final data = await _gql.mutate(Ops.createPosOrder, variables: {
        'posSessionId': posSessionId,
        'customerId': customerId,
        'items': items,
        'payments': payments,
        'clientOrderId': orderId,
      });
      final order = data['createPosOrder'] as Map<String, dynamic>;
      return SubmitResult(
        SubmitStatus.confirmed,
        displayNumber: order['displayNumber'] as String?,
      );
    } on GraphQLAppException catch (e) {
      if (!e.isNetworkError) rethrow; // a real validation error must surface.
      if (!queueWhenOffline) rethrow;
      await _queue.enqueue(QueuedOrder(
        localId: orderId,
        posSessionId: posSessionId,
        customerId: customerId,
        items: items,
        payments: payments,
        createdAt: DateTime.now().toIso8601String(),
        totalMinor: totalMinor,
      ));
      _scheduleRetries();
      notifyListeners();
      return SubmitResult(SubmitStatus.queued);
    } finally {
      _inFlightLocalIds.remove(orderId);
    }
  }

  /// Quick-capture one or more Order Dump lines from the register topbar.
  /// Preserves exact capture timestamps and queues durably if offline.
  Future<SubmitStatus> submitOrderDumps({
    required String posId,
    required List<String> lines,
  }) async {
    final cleaned =
        lines.map((l) => l.trim()).where((l) => l.isNotEmpty).toList();
    if (cleaned.isEmpty) return SubmitStatus.confirmed;

    final now = DateTime.now().toUtc();
    final capturedAt = now.toIso8601String();
    final stamp = now.microsecondsSinceEpoch;
    final entries = <QueuedOrderDump>[
      for (var i = 0; i < cleaned.length; i++)
        QueuedOrderDump(
          clientDumpId: 'dump-$stamp-$i',
          posId: posId,
          rawText: cleaned[i],
          capturedAt: capturedAt,
        ),
    ];

    try {
      await _gql.mutate(
        Ops.addOrderDumps,
        variables: {
          'input': {
            'source': 'pos',
            if (posId.isNotEmpty) 'posId': posId,
            'entries':
                entries
                    .map(
                      (e) => {
                        'rawText': e.rawText,
                        'capturedAt': e.capturedAt,
                        'clientDumpId': e.clientDumpId,
                      },
                    )
                    .toList(),
          },
        },
      );
      return SubmitStatus.confirmed;
    } on GraphQLAppException catch (e) {
      if (!e.isNetworkError) rethrow;
      await _dumpQueue.enqueueAll(entries);
      _scheduleRetries();
      notifyListeners();
      return SubmitStatus.queued;
    }
  }

  /// Attempt to submit every queued order (and any queued order dumps).
  /// Stops on network or auth errors. Returns the number of sales confirmed.
  ///
  /// Queued orders are NEVER deleted on error — an order is only removed after
  /// `createPosOrder` succeeds.
  Future<int> flushQueue() async {
    if (!_hasPendingWork || _busy) return 0;
    if (!isAuthenticated()) {
      _stopRetries();
      return 0;
    }
    _setBusy(true);
    var flushed = 0;
    var networkOrAuthStopped = false;
    try {
      for (final order in _queue.all) {
        if (!isAuthenticated()) {
          _stopRetries();
          networkOrAuthStopped = true;
          break;
        }
        if (_inFlightLocalIds.contains(order.localId)) continue;
        _inFlightLocalIds.add(order.localId);
        try {
          await _gql.mutate(Ops.createPosOrder, variables: {
            'posSessionId': order.posSessionId,
            'customerId': order.customerId,
            'items': order.items,
            'payments': order.payments,
            'clientOrderId': order.localId,
          });
          await _queue.remove(order);
          flushed++;
        } on GraphQLAppException catch (e) {
          if (e.isNetworkError) {
            networkOrAuthStopped = true;
            break; // still offline — try again later.
          }
          if (_authStopCodes.contains(e.code)) {
            networkOrAuthStopped = true;
            // Signed out, session expired, or access token rejected: preserve
            // every queued order. If we still have a refresh token (e.g. clock
            // skew), try rotating once so the next retry has a fresh token.
            if (e.code == 'UNAUTHENTICATED' && isAuthenticated()) {
              try {
                await onUnauthenticated();
              } catch (_) {
                // Keep all queued orders regardless of refresh outcome.
              }
            }
            if (!isAuthenticated()) _stopRetries();
            break;
          }
          if (_permissionStopCodes.contains(e.code)) {
            // Current account cannot create POS orders (e.g. different user or
            // pending 2FA setup). Keep the order and stop this pass.
            await _queue.recordFailure(
              order.localId,
              error: e.message,
              code: e.code,
            );
            break;
          }
          // Never erase a queued sale on server rejection (e.g. closed shift or
          // transient server error). Record the reason and continue so later
          // valid queued sales can still flush.
          await _queue.recordFailure(
            order.localId,
            error: e.message,
            code: e.code,
          );
        } catch (_) {
          // Unexpected runtime/client error: preserve all queued orders.
          networkOrAuthStopped = true;
          break;
        } finally {
          _inFlightLocalIds.remove(order.localId);
        }
      }

      if (!networkOrAuthStopped && !_dumpQueue.isEmpty && isAuthenticated()) {
        final byPos = <String, List<QueuedOrderDump>>{};
        for (final entry in _dumpQueue.all) {
          byPos.putIfAbsent(entry.posId, () => []).add(entry);
        }
        for (final group in byPos.entries) {
          if (!isAuthenticated()) break;
          final batch = group.value;
          try {
            await _gql.mutate(
              Ops.addOrderDumps,
              variables: {
                'input': {
                  'source': 'pos',
                  if (group.key.isNotEmpty) 'posId': group.key,
                  'entries':
                      batch
                          .map(
                            (e) => {
                              'rawText': e.rawText,
                              'capturedAt': e.capturedAt,
                              'clientDumpId': e.clientDumpId,
                            },
                          )
                          .toList(),
                },
              },
            );
            await _dumpQueue.removeIds(
              batch.map((e) => e.clientDumpId).toSet(),
            );
          } on GraphQLAppException catch (e) {
            if (e.isNetworkError) break;
            if (_authStopCodes.contains(e.code)) {
              if (e.code == 'UNAUTHENTICATED' && isAuthenticated()) {
                try {
                  await onUnauthenticated();
                } catch (_) {}
              }
              if (!isAuthenticated()) _stopRetries();
              break;
            }
            break;
          } catch (_) {
            break;
          }
        }
      }
    } finally {
      _setBusy(false);
      if (!_hasPendingWork || !isAuthenticated()) {
        _stopRetries();
      } else {
        _scheduleRetries();
      }
      notifyListeners();
    }
    return flushed;
  }

  void _setBusy(bool value) {
    _busy = value;
    notifyListeners();
  }
}
