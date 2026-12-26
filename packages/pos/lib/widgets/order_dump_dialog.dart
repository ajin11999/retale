import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../i18n/i18n_service.dart';
import '../sync/sync_service.dart';
import 'common.dart';

/// Opens the compact Order Dump quick-capture dialog from the register topbar.
Future<void> showOrderDumpDialog(
  BuildContext context, {
  required String posId,
}) async {
  final outcome = await showDialog<_OrderDumpOutcome>(
    context: context,
    builder: (_) => OrderDumpDialog(posId: posId),
  );
  if (outcome == null || !context.mounted) return;

  final message =
      outcome.status == SubmitStatus.confirmed
          ? tr('orderDump.savedSnack', {'count': outcome.count})
          : tr('orderDump.queuedSnack', {'count': outcome.count});

  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(
      SnackBar(
        content: Text(message),
        duration: const Duration(seconds: 2),
        behavior: SnackBarBehavior.floating,
      ),
    );
}

class _OrderDumpOutcome {
  const _OrderDumpOutcome({required this.status, required this.count});
  final SubmitStatus status;
  final int count;
}

class OrderDumpDialog extends StatefulWidget {
  const OrderDumpDialog({super.key, required this.posId});

  final String posId;

  @override
  State<OrderDumpDialog> createState() => _OrderDumpDialogState();
}

class _OrderDumpDialogState extends State<OrderDumpDialog> {
  final _controller = TextEditingController();
  late final _focusNode = FocusNode(
    debugLabel: 'order-dump-input',
    onKeyEvent: _handleKeyEvent,
  );

  bool _submitting = false;
  String? _error;

  List<String> get _nonEmptyLines =>
      _controller.text
          .split(RegExp(r'\r?\n'))
          .map((l) => l.trim())
          .where((l) => l.isNotEmpty)
          .toList();

  @override
  void dispose() {
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  KeyEventResult _handleKeyEvent(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    final kb = HardwareKeyboard.instance;
    final submitMod = kb.isControlPressed || kb.isMetaPressed;
    if (submitMod &&
        (event.logicalKey == LogicalKeyboardKey.enter ||
            event.logicalKey == LogicalKeyboardKey.numpadEnter)) {
      _submit();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  Future<void> _submit() async {
    final lines = _nonEmptyLines;
    if (lines.isEmpty || _submitting) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final status = await SyncService.instance.submitOrderDumps(
        posId: widget.posId,
        lines: lines,
      );
      if (!mounted) return;
      Navigator.of(context).pop(
        _OrderDumpOutcome(status: status, count: lines.length),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _error = describeError(e);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final lineCount = _nonEmptyLines.length;
    final pendingOffline = SyncService.instance.pendingDumpCount;

    return AlertDialog(
      titlePadding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
      contentPadding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      title: Row(
        children: [
          const Icon(Icons.playlist_add, size: 20),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              tr('orderDump.title'),
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
            ),
          ),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
            decoration: BoxDecoration(
              color: theme.colorScheme.surfaceContainerHighest,
              borderRadius: BorderRadius.circular(4),
            ),
            child: Text(
              "F8 · Ctrl+'",
              style: theme.textTheme.labelSmall?.copyWith(
                fontFamily: 'monospace',
              ),
            ),
          ),
        ],
      ),
      content: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 380, maxWidth: 460),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              key: const ValueKey('order-dump-input'),
              controller: _controller,
              focusNode: _focusNode,
              autofocus: true,
              enabled: !_submitting,
              minLines: 3,
              maxLines: 7,
              keyboardType: TextInputType.multiline,
              onChanged: (_) => setState(() {}),
              style: const TextStyle(fontSize: 13.5),
              decoration: InputDecoration(
                hintText: tr('orderDump.placeholder'),
                isDense: true,
                border: const OutlineInputBorder(),
                contentPadding: const EdgeInsets.all(10),
              ),
            ),
            const SizedBox(height: 6),
            Text(
              tr('orderDump.helper'),
              style: theme.textTheme.bodySmall?.copyWith(
                fontSize: 11.5,
                color: theme.hintColor,
              ),
            ),
            if (pendingOffline > 0) ...[
              const SizedBox(height: 4),
              Text(
                tr('orderDump.queuedBanner', {'count': pendingOffline}),
                style: theme.textTheme.bodySmall?.copyWith(
                  fontSize: 11.5,
                  color: theme.colorScheme.tertiary,
                ),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 6),
              Text(
                _error!,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.error,
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _submitting ? null : () => Navigator.of(context).pop(),
          child: Text(tr('common.cancel')),
        ),
        FilledButton(
          key: const ValueKey('order-dump-submit'),
          onPressed: _submitting || lineCount == 0 ? null : _submit,
          child:
              _submitting
                  ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                  : Text(
                    lineCount > 0
                        ? '${tr('common.save')} ($lineCount)'
                        : tr('common.save'),
                  ),
        ),
      ],
    );
  }
}
