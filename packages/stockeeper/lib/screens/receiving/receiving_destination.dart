import 'package:flutter/material.dart';

import '../../models/models.dart';
import '../location_picker_screen.dart';

enum _DestinationMode { one, preferred, preferredWithFallback }

typedef ReceivingDestination =
    ({String? locationId, bool usePreferredLocations});

Future<ReceivingDestination?> chooseReceivingDestination(
  BuildContext context,
) async {
  final mode = await showDialog<_DestinationMode>(
    context: context,
    builder:
        (dialogContext) => SimpleDialog(
          title: const Text('Receiving destination'),
          children: [
            SimpleDialogOption(
              onPressed:
                  () => Navigator.pop(dialogContext, _DestinationMode.one),
              child: const Text('One location for all items'),
            ),
            SimpleDialogOption(
              onPressed:
                  () =>
                      Navigator.pop(dialogContext, _DestinationMode.preferred),
              child: const Text('Use each item’s preferred location'),
            ),
            SimpleDialogOption(
              onPressed:
                  () => Navigator.pop(
                    dialogContext,
                    _DestinationMode.preferredWithFallback,
                  ),
              child: const Text('Use preferred locations with a fallback'),
            ),
          ],
        ),
  );
  if (mode == null || !context.mounted) return null;
  if (mode == _DestinationMode.preferred) {
    return (locationId: null, usePreferredLocations: true);
  }
  final location = await Navigator.of(context).push<LocationNode>(
    MaterialPageRoute(
      builder:
          (_) => LocationPickerScreen(
            title:
                mode == _DestinationMode.one
                    ? 'Receive into which location?'
                    : 'Choose a fallback location',
          ),
    ),
  );
  if (location == null) return null;
  return (
    locationId: location.id,
    usePreferredLocations: mode == _DestinationMode.preferredWithFallback,
  );
}
