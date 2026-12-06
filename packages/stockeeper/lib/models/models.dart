/// Plain data models for the Stockeeper flows, decoded from GraphQL maps.
library;

/// One purchase order in the receiving or reconcile list.
class PurchaseSummary {
  PurchaseSummary({
    required this.id,
    required this.vendorName,
    required this.date,
    required this.items,
    this.status = 'open',
    this.openCheckQty = 0,
  });

  final String id;
  final String vendorName;
  final String date;
  final String status;
  final List<PurchaseItemSummary> items;

  /// Qty staged in the open draft receiving check (uncommitted). The PO list
  /// folds this into its progress so the bar moves as staff count — plain
  /// `qtyDelivered` only advances when the check is committed in the console.
  final num openCheckQty;

  num get totalOrdered =>
      items.fold<num>(0, (sum, i) => sum + i.qtyOrdered);
  num get totalDelivered =>
      items.fold<num>(0, (sum, i) => sum + i.qtyDelivered);

  /// Committed receipts plus the uncommitted draft — what the progress bar shows.
  num get provisionalDelivered => totalDelivered + openCheckQty;

  factory PurchaseSummary.fromJson(Map<String, dynamic> j) => PurchaseSummary(
        id: j['id'] as String,
        vendorName: j['snapshotVendorName'] as String,
        date: j['date'] as String,
        status: (j['status'] as String?) ?? 'open',
        openCheckQty: (j['openCheckQty'] as num?) ?? 0,
        items: (j['items'] as List<dynamic>)
            .map((i) => PurchaseItemSummary.fromJson(i as Map<String, dynamic>))
            .toList(),
      );
}

/// One line of a purchase order (list-view granularity).
class PurchaseItemSummary {
  PurchaseItemSummary({
    required this.id,
    required this.variantId,
    required this.description,
    required this.qtyOrdered,
    required this.qtyDelivered,
  });

  final String id;
  final String? variantId;
  final String? description;
  final num qtyOrdered;
  final num qtyDelivered;

  factory PurchaseItemSummary.fromJson(Map<String, dynamic> j) =>
      PurchaseItemSummary(
        id: j['id'] as String,
        variantId: j['variantId'] as String?,
        description: j['description'] as String?,
        qtyOrdered: j['qtyOrdered'] as num,
        qtyDelivered: j['qtyDelivered'] as num,
      );
}

/// The open draft receiving check (a draft PurchaseDelivery).
class ReceivingCheck {
  ReceivingCheck({
    required this.id,
    required this.targetLocationId,
    this.usePreferredLocations = false,
  });

  final String id;
  final String? targetLocationId;
  final bool usePreferredLocations;

  factory ReceivingCheck.fromJson(Map<String, dynamic> j) => ReceivingCheck(
        id: j['id'] as String,
        targetLocationId: j['targetLocationId'] as String?,
        usePreferredLocations: j['usePreferredLocations'] == true,
      );
}

/// A purchase line as the receiving screen sees it, draft check folded in.
class ReceivingLine {
  ReceivingLine({
    required this.purchaseItemId,
    required this.variantId,
    required this.description,
    required this.qtyOrdered,
    required this.qtyDelivered,
    required this.remaining,
    required this.qtyInCheck,
  });

  final String purchaseItemId;
  final String? variantId;
  final String? description;
  final num qtyOrdered;
  final num qtyDelivered;

  /// qtyOrdered − qtyDelivered: what is still owed before this check.
  final num remaining;

  /// Qty staged in the open draft check; mutable for optimistic updates.
  num qtyInCheck;

  factory ReceivingLine.fromJson(Map<String, dynamic> j) {
    final item = j['purchaseItem'] as Map<String, dynamic>;
    return ReceivingLine(
      purchaseItemId: item['id'] as String,
      variantId: item['variantId'] as String?,
      description: item['description'] as String?,
      qtyOrdered: j['qtyOrdered'] as num,
      qtyDelivered: j['qtyDelivered'] as num,
      remaining: j['remaining'] as num,
      qtyInCheck: j['qtyInCheck'] as num,
    );
  }
}

/// A variant's on-hand at the reconcile location.
class StockLevel {
  StockLevel({
    required this.variantId,
    required this.productId,
    required this.productName,
    required this.sku,
    required this.label,
    required this.barcode,
    required this.unit,
    required this.qtyDecimals,
    required this.onHand,
    this.locationId,
    this.preferredLocationName,
    this.categoryId,
  });

  final String variantId;
  final String productId;
  final String productName;
  final String sku;
  final String? label;
  final String? barcode;
  final String unit;
  final int qtyDecimals;
  final num onHand;
  final String? locationId;
  final String? preferredLocationName;
  final String? categoryId;

  StockLevel withCategoryId(String? categoryId) => StockLevel(
        variantId: variantId,
        productId: productId,
        productName: productName,
        sku: sku,
        label: label,
        barcode: barcode,
        unit: unit,
        qtyDecimals: qtyDecimals,
        onHand: onHand,
        locationId: locationId,
        preferredLocationName: preferredLocationName,
        categoryId: categoryId,
      );

  /// Display name: `Product · label` (label only when present). The SKU is
  /// intentionally excluded — tiles render it on its own greyed line via
  /// `ProductTitleText`, so keeping it here would bloat single-line labels
  /// (snackbars, dialog titles). Match against [sku] separately when
  /// searching.
  String get displayName => [
        productName,
        if (label != null && label!.isNotEmpty) label!,
      ].join(' · ');

  factory StockLevel.fromJson(Map<String, dynamic> j) => StockLevel(
        variantId: j['variantId'] as String,
        productId: j['productId'] as String,
        productName: j['productName'] as String,
        sku: j['sku'] as String,
        label: j['label'] as String?,
        barcode: j['barcode'] as String?,
        unit: j['unit'] as String,
        qtyDecimals: j['qtyDecimals'] as int,
        onHand: j['onHand'] as num,
        locationId: j['locationId'] as String?,
        preferredLocationName: j['preferredLocationName'] as String?,
        categoryId: j['categoryId'] as String?,
      );
}

/// One node of the product category tree for reconcile filtering.
class CategoryNode {
  CategoryNode({
    required this.id,
    required this.name,
    this.parentId,
    this.archivedAt,
  });

  final String id;
  final String name;
  final String? parentId;
  final String? archivedAt;

  bool get isArchived => archivedAt != null && archivedAt!.isNotEmpty;

  factory CategoryNode.fromJson(Map<String, dynamic> j) => CategoryNode(
        id: j['id'] as String,
        name: j['name'] as String,
        parentId: j['parentId'] as String?,
        archivedAt: j['archivedAt'] as String?,
      );
}

/// Flattened category row with tree depth and full breadcrumb path.
class CategoryTreeEntry {
  const CategoryTreeEntry({
    required this.category,
    required this.depth,
    required this.pathLabel,
  });

  final CategoryNode category;
  final int depth;
  final String pathLabel;
}

/// Summary of a product for the Reconcile product filter picker.
class ProductFilterOption {
  const ProductFilterOption({
    required this.id,
    required this.name,
    this.categoryId,
    required this.variantCount,
    this.isArchived = false,
  });

  final String id;
  final String name;
  final String? categoryId;
  final int variantCount;
  final bool isArchived;
}

/// Collects [rootId] and all descendant category IDs from [categories].
Set<String> collectCategoryAndDescendants(
  String rootId,
  List<CategoryNode> categories,
) {
  final childrenByParent = <String, List<String>>{};
  for (final c in categories) {
    if (c.parentId != null) {
      childrenByParent.putIfAbsent(c.parentId!, () => []).add(c.id);
    }
  }
  final result = <String>{};
  final queue = <String>[rootId];
  while (queue.isNotEmpty) {
    final current = queue.removeLast();
    if (!result.add(current)) continue;
    final children = childrenByParent[current];
    if (children != null) {
      queue.addAll(children);
    }
  }
  return result;
}

/// Orders active categories in depth-first alphabetical tree order with breadcrumbs.
List<CategoryTreeEntry> buildCategoryTreeEntries(List<CategoryNode> categories) {
  final active = categories.where((c) => !c.isArchived).toList()
    ..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
  final byId = {for (final c in active) c.id: c};
  final children = <String?, List<CategoryNode>>{};
  for (final c in active) {
    final parentKey =
        (c.parentId != null && byId.containsKey(c.parentId)) ? c.parentId : null;
    children.putIfAbsent(parentKey, () => []).add(c);
  }

  final out = <CategoryTreeEntry>[];
  final visited = <String>{};
  void visit(String? parentId, int depth, List<String> ancestors) {
    for (final node in children[parentId] ?? const <CategoryNode>[]) {
      if (!visited.add(node.id)) continue;
      final path = [...ancestors, node.name];
      out.add(CategoryTreeEntry(
        category: node,
        depth: depth,
        pathLabel: path.join(' › '),
      ));
      visit(node.id, depth + 1, path);
    }
  }

  visit(null, 0, const []);
  return out;
}

/// One node of the location tree for the picker.
class LocationNode {
  LocationNode({required this.id, required this.name, required this.parentId});

  final String id;
  final String name;
  final String? parentId;

  factory LocationNode.fromJson(Map<String, dynamic> j) => LocationNode(
        id: j['id'] as String,
        name: j['name'] as String,
        parentId: j['parentId'] as String?,
      );
}

class VariantInfo {
  final String productName;
  final String? sku;
  final String? label;

  final String? preferredLocationId;

  VariantInfo(this.productName, this.sku, this.label, {this.preferredLocationId});

  String get displayName => [
        productName,
        if (label != null && label!.isNotEmpty) label,
      ].join(' · ');

  @override
  String toString() => displayName;
}

/// Builds `variantId -> VariantInfo` from the products query.
/// PurchaseItem carries no variant label, so receiving lines look up here
/// and fall back to the line's free-text description.
Map<String, VariantInfo> buildVariantLabelMap(List<dynamic> products) {
  final map = <String, VariantInfo>{};
  for (final p in products) {
    final product = p as Map<String, dynamic>;
    final name = product['name'] as String;
    for (final v in product['variants'] as List<dynamic>) {
      final variant = v as Map<String, dynamic>;
      final sku = variant['sku'] as String?;
      final label = variant['label'] as String?;
      map[variant['id'] as String] = VariantInfo(
        name, sku, label, preferredLocationId: variant['preferredLocationId'] as String?,
      );
    }
  }
  return map;
}

class TransferSummary {
  TransferSummary({
    required this.id,
    required this.targetLocationId,
    required this.createdAt,
    this.usePreferredLocations = false,
    this.notes,
    required this.status,
    required this.items,
  });

  final String id;
  final String targetLocationId;
  final bool usePreferredLocations;
  final String createdAt;
  final String? notes;
  final String status;
  final List<TransferItem> items;

  factory TransferSummary.fromJson(Map<String, dynamic> j) => TransferSummary(
        id: j['id'] as String,
        targetLocationId: j['targetLocationId'] as String,
        usePreferredLocations: j['usePreferredLocations'] == true,
        createdAt: j['createdAt'] as String,
        notes: j['notes'] as String?,
        status: j['status'] as String,
        items: (j['items'] as List<dynamic>)
            .map((i) => TransferItem.fromJson(i as Map<String, dynamic>))
            .toList(),
      );
}

class TransferItem {
  TransferItem({
    required this.id,
    required this.variantId,
    required this.sourceLocationId,
    required this.qty,
  });

  final String id;
  final String variantId;
  final String sourceLocationId;
  final num qty;

  factory TransferItem.fromJson(Map<String, dynamic> j) => TransferItem(
        id: j['id'] as String,
        variantId: j['variantId'] as String,
        sourceLocationId: j['sourceLocationId'] as String,
        qty: j['qty'] as num,
      );
}
