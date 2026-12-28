import 'package:flutter/material.dart';

import '../cache/product_cache.dart';
import '../config/app_config.dart';
import '../i18n/i18n_service.dart';
import '../models/money.dart';
import '../models/quick_picker.dart';

/// Resolve a Quick Picker thumbnail URL against the configured API base when it
/// is an API-relative path (e.g. `/product-images/<id>.webp`). Passes through
/// values that are already absolute `http://` / `https://` URLs.
String? resolveQuickPickerImageUrl(String? url, {String? apiUrl}) {
  if (url == null || url.isEmpty) return null;
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return url;
  }
  final base = apiUrl ?? AppConfig.instance.apiUrl;
  if (base == null || base.isEmpty) return null;
  final trimmed = base.replaceAll(RegExp(r'/+$'), '');
  final path = url.startsWith('/') ? url : '/$url';
  return '$trimmed$path';
}

class QuickPickerGrid extends StatelessWidget {
  const QuickPickerGrid({
    super.key,
    required this.groups,
    required this.selectedKey,
    required this.onGroupSelected,
    required this.findVariant,
    required this.quantities,
    required this.usingSavedLayout,
    required this.onAdd,
  });

  final List<QuickPickGroup> groups;
  final String selectedKey;
  final ValueChanged<String> onGroupSelected;
  final CatalogVariant? Function(String variantId) findVariant;
  final Map<String, int> quantities;
  final bool usingSavedLayout;
  final ValueChanged<CatalogVariant> onAdd;

  @override
  Widget build(BuildContext context) {
    final group = groups.firstWhere((group) => group.key == selectedKey);
    final locale = I18nService.instance.currentLocale;
    final theme = Theme.of(context);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 108),
            child: SingleChildScrollView(
              primary: false,
              child: Wrap(
                spacing: 8,
                children: [
                  for (final tab in groups)
                    ChoiceChip(
                      label: Text(tab.labelFor(locale)),
                      selected: tab.key == selectedKey,
                      onSelected: (_) => onGroupSelected(tab.key),
                      showCheckmark: false,
                    ),
                ],
              ),
            ),
          ),
        ),
        if (group.items.isNotEmpty)
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
            child: Text(
              [
                if (usingSavedLayout) tr('register.quickPickerSavedLayout'),
                tr('register.quickPickerStockSource'),
              ].join(' · '),
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        Expanded(
          child:
              group.items.isEmpty
                  ? Center(child: Text(tr('register.quickPickerTabEmpty')))
                  : LayoutBuilder(
                    builder: (context, constraints) {
                      final columns =
                          ((constraints.maxWidth - 16) ~/ 176)
                              .clamp(1, 6)
                              .toInt();
                      final scaledText = MediaQuery.textScalerOf(
                        context,
                      ).scale(16);
                      final gridDelegate =
                          SliverGridDelegateWithFixedCrossAxisCount(
                            crossAxisCount: columns,
                            mainAxisExtent:
                                120 +
                                (scaledText - 16).clamp(0.0, 32.0).toDouble() *
                                    4,
                            crossAxisSpacing: 8,
                            mainAxisSpacing: 8,
                          );
                      final assignedIds = {
                        for (final section in group.sections)
                          ...section.variantIds,
                      };
                      final rows = [
                        (
                          label: null,
                          items:
                              group.items
                                  .where(
                                    (item) =>
                                        !assignedIds.contains(item.variantId),
                                  )
                                  .toList(),
                        ),
                        for (final section in group.sections)
                          (
                            label: section.label,
                            items:
                                group.items
                                    .where(
                                      (item) => section.variantIds.contains(
                                        item.variantId,
                                      ),
                                    )
                                    .toList(),
                          ),
                      ];
                      return CustomScrollView(
                        key: PageStorageKey('quick-picker-${group.key}'),
                        slivers: [
                          for (final row in rows.where(
                            (row) => row.items.isNotEmpty,
                          )) ...[
                            if (row.label case final label?)
                              SliverToBoxAdapter(
                                child: Padding(
                                  padding: const EdgeInsets.fromLTRB(
                                    12,
                                    8,
                                    12,
                                    0,
                                  ),
                                  child: Semantics(
                                    header: true,
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          label,
                                          style: theme.textTheme.titleSmall,
                                        ),
                                        const Divider(),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(12, 4, 12, 12),
                              sliver: SliverGrid.builder(
                                gridDelegate: gridDelegate,
                                itemCount: row.items.length,
                                itemBuilder: (context, index) {
                                  final item = row.items[index];
                                  final match = findVariant(item.variantId);
                                  final sellable =
                                      match != null &&
                                      match.product.kind == 'physical' &&
                                      match.variant.unit == 'piece';
                                  return _QuickPickTile(
                                    key: ValueKey(item.variantId),
                                    item: item,
                                    catalogVariant: match,
                                    quantity: quantities[item.variantId] ?? 0,
                                    onTap: sellable ? () => onAdd(match) : null,
                                  );
                                },
                              ),
                            ),
                          ],
                        ],
                      );
                    },
                  ),
        ),
      ],
    );
  }
}

class _QuickPickTile extends StatelessWidget {
  const _QuickPickTile({
    super.key,
    required this.item,
    required this.catalogVariant,
    required this.quantity,
    required this.onTap,
  });

  final QuickPickItem item;
  final CatalogVariant? catalogVariant;
  final int quantity;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final entry = catalogVariant;
    final name = entry?.product.name ?? item.productName;
    final label = (entry?.variant.label ?? item.variantLabel)?.trim();
    final price = entry?.variant.priceMinor ?? item.priceMinor;
    final stock = entry?.variant.totalQty;
    final displayName = item.tileLabel?.trim();
    final title =
        displayName != null && displayName.isNotEmpty
            ? displayName
            : (label == null || label.isEmpty ? name : '$name · $label');
    final thumbnail =
        item.displayStyle == 'photo'
            ? resolveQuickPickerImageUrl(item.thumbnailUrl)
            : null;

    return Card(
      margin: EdgeInsets.zero,
      color:
          onTap == null
              ? scheme.surfaceContainerHighest
              : scheme.surfaceContainerLow,
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (thumbnail != null && thumbnail.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: Image.network(
                          thumbnail,
                          width: 44,
                          height: 34,
                          fit: BoxFit.contain,
                          excludeFromSemantics: true,
                          errorBuilder:
                              (context, error, stack) =>
                                  const SizedBox.shrink(),
                        ),
                      ),
                    Expanded(
                      child: Text(
                        title,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.titleMedium?.copyWith(
                          fontWeight: FontWeight.bold,
                        ),
                      ),
                    ),
                    if (quantity > 0)
                      Padding(
                        padding: const EdgeInsets.only(left: 4),
                        child: Text(
                          '×$quantity',
                          semanticsLabel: tr('register.quickPickerInCart', {
                            'count': quantity,
                          }),
                          style: theme.textTheme.labelLarge?.copyWith(
                            color: scheme.primary,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      'Rp ${Money.format(price)}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                  ),
                  const SizedBox(width: 4),
                  Flexible(
                    child: Text(
                      onTap == null || stock == null
                          ? tr('register.quickPickerSkuUnavailable')
                          : tr('register.quickPickerStock', {
                            'count': Money.format(stock),
                          }),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.labelSmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
