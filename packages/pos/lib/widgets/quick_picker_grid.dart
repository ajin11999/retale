import 'package:flutter/material.dart';

import '../cache/product_cache.dart';
import '../config/app_config.dart';
import '../i18n/i18n_service.dart';
import '../models/money.dart';
import '../models/quick_picker.dart';
import '../theme/pos_theme.dart';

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
    final scheme = theme.colorScheme;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(10, 4, 10, 2),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 84),
            child: SingleChildScrollView(
              primary: false,
              child: Wrap(
                spacing: 6,
                runSpacing: 4,
                children: [
                  for (final tab in groups)
                    ChoiceChip(
                      elevation: 0,
                      pressElevation: 0,
                      visualDensity: const VisualDensity(
                        horizontal: -2,
                        vertical: -3,
                      ),
                      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 0,
                      ),
                      labelPadding: const EdgeInsets.symmetric(horizontal: 4),
                      backgroundColor: scheme.surface,
                      selectedColor: PosTheme.activeFill(scheme),
                      side: PosTheme.borderSide(
                        scheme,
                        active: tab.key == selectedKey,
                      ),
                      shape: const RoundedRectangleBorder(
                        borderRadius: PosTheme.borderRadius,
                      ),
                      labelStyle: TextStyle(
                        fontSize: 12.5,
                        fontWeight:
                            tab.key == selectedKey
                                ? FontWeight.w600
                                : FontWeight.w500,
                        color:
                            tab.key == selectedKey
                                ? scheme.onPrimaryContainer
                                : scheme.onSurface,
                      ),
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
            padding: const EdgeInsets.fromLTRB(10, 2, 10, 2),
            child: Text(
              [
                if (usingSavedLayout) tr('register.quickPickerSavedLayout'),
                tr('register.quickPickerStockSource'),
              ].join(' · '),
              style: theme.textTheme.bodySmall?.copyWith(
                fontSize: 11,
                color: scheme.onSurfaceVariant,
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
                          ((constraints.maxWidth - 16) ~/ 164)
                              .clamp(1, 6)
                              .toInt();
                      final scaledText = MediaQuery.textScalerOf(
                        context,
                      ).scale(16);
                      final gridDelegate =
                          SliverGridDelegateWithFixedCrossAxisCount(
                            crossAxisCount: columns,
                            mainAxisExtent:
                                86 +
                                (scaledText - 16).clamp(0.0, 32.0).toDouble() *
                                    3.5,
                            crossAxisSpacing: 6,
                            mainAxisSpacing: 6,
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
                                    10,
                                    6,
                                    10,
                                    2,
                                  ),
                                  child: Semantics(
                                    header: true,
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          label,
                                          style: theme.textTheme.labelMedium
                                              ?.copyWith(
                                                fontWeight: FontWeight.w700,
                                                color: scheme.onSurfaceVariant,
                                              ),
                                        ),
                                        const SizedBox(height: 3),
                                        const Divider(height: 1),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(10, 4, 10, 8),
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

    final inCart = quantity > 0;
    final disabled = onTap == null;

    return Card(
      elevation: 0,
      shadowColor: Colors.transparent,
      surfaceTintColor: Colors.transparent,
      margin: EdgeInsets.zero,
      color:
          disabled
              ? scheme.surfaceContainerLow
              : inCart
              ? PosTheme.activeFill(scheme)
              : scheme.surface,
      shape: PosTheme.outlinedShape(
        scheme,
        active: inCart && !disabled,
        disabled: disabled,
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(7),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (thumbnail != null && thumbnail.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(4),
                          child: Image.network(
                            thumbnail,
                            width: 36,
                            height: 28,
                            fit: BoxFit.contain,
                            excludeFromSemantics: true,
                            errorBuilder:
                                (context, error, stack) =>
                                    const SizedBox.shrink(),
                          ),
                        ),
                      ),
                    Expanded(
                      child: Text(
                        title,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          height: 1.2,
                          color:
                              disabled
                                  ? scheme.onSurfaceVariant
                                  : scheme.onSurface,
                        ),
                      ),
                    ),
                    if (inCart)
                      Padding(
                        padding: const EdgeInsets.only(left: 4),
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            color: scheme.primaryContainer,
                            borderRadius: BorderRadius.circular(4),
                            border: Border.all(
                              color: scheme.primary.withValues(alpha: 0.45),
                            ),
                          ),
                          child: Text(
                            '×$quantity',
                            semanticsLabel: tr('register.quickPickerInCart', {
                              'count': quantity,
                            }),
                            style: TextStyle(
                              fontSize: 11,
                              color: scheme.onPrimaryContainer,
                              fontWeight: FontWeight.w700,
                              height: 1.2,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 2),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Flexible(
                    child: Text(
                      'Rp ${Money.format(price)}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.bold,
                        color:
                            disabled
                                ? scheme.onSurfaceVariant
                                : scheme.onSurface,
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      disabled || stock == null
                          ? tr('register.quickPickerSkuUnavailable')
                          : tr('register.quickPickerStock', {
                            'count': Money.format(stock),
                          }),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      textAlign: TextAlign.right,
                      style: TextStyle(
                        fontSize: 11,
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
