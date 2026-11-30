import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../models/product.dart';

typedef CatalogVariant = ({Product product, Variant variant});

/// Offline product catalog cache, so the register can look up and ring items
/// while the API is unreachable.
///
/// Stored as a JSON string in shared_preferences — this works uniformly on
/// Windows, Linux and web (localStorage). Only product *metadata* is cached;
/// image bytes are never stored here (images are remote URLs).
class ProductCache {
  ProductCache._();
  static final ProductCache instance = ProductCache._();

  static const _key = 'products_cache';

  List<Product> _products = [];
  Map<String, CatalogVariant> _variantsById = {};
  List<CatalogVariant> _sellable = [];
  DateTime? _refreshedAt;

  List<Product> get all => List.unmodifiable(_products);
  DateTime? get refreshedAt => _refreshedAt;
  bool get isEmpty => _products.isEmpty;

  /// Open-price products (loose hardware sold by a guessed lump). Surfaced as a
  /// quick-tile palette in the register rather than through normal search.
  List<Product> get openPriceProducts =>
      _products.where((p) => p.kind == 'open_price').toList();

  /// Load the cache into memory on startup.
  Future<void> load() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(_key);
      if (raw == null) return;
      final json = jsonDecode(raw) as Map<String, dynamic>;
      _refreshedAt = DateTime.tryParse(json['refreshedAt'] as String? ?? '');
      _replaceProducts(
        (json['products'] as List<dynamic>)
            .map((p) => Product.fromJson(p as Map<String, dynamic>))
            .toList(),
      );
    } catch (_) {
      _replaceProducts([]);
      _refreshedAt = null;
    }
  }

  /// Replace the cache with a freshly fetched catalog and persist it.
  Future<void> replaceAll(List<Product> products) async {
    _replaceProducts(products);
    _refreshedAt = DateTime.now();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      _key,
      jsonEncode({
        'refreshedAt': _refreshedAt!.toIso8601String(),
        'products': products.map((p) => p.toJson()).toList(),
      }),
    );
  }

  void _replaceProducts(List<Product> products) {
    _products = products;
    _variantsById = {
      for (final product in products)
        for (final variant in product.variants)
          variant.id: (product: product, variant: variant),
    };
    _sellable =
        _variantsById.values
            .where((item) => item.product.kind != 'open_price')
            .toList();
  }

  CatalogVariant? findVariant(String id) => _variantsById[id];

  /// Match each SKU independently. Product names are shared, but tokens from
  /// a sibling variant must never make a particular SKU appear in the list.
  List<CatalogVariant> searchVariants(String query) {
    final text = query.trim().toLowerCase();
    if (text.isEmpty) return List.unmodifiable(_sellable);
    final terms = text.split(RegExp(r'\s+'));
    final skuMatches = <CatalogVariant>[];
    final barcodeMatches = <CatalogVariant>[];
    final otherMatches = <CatalogVariant>[];
    for (final item in _sellable) {
      final sku = item.variant.sku.toLowerCase();
      final barcode = item.variant.barcode?.toLowerCase();
      if (sku == text) {
        skuMatches.add(item);
        continue;
      }
      if (barcode == text) {
        barcodeMatches.add(item);
        continue;
      }
      final haystack = [
        item.product.name.toLowerCase(),
        item.product.publicDisplayName.toLowerCase(),
        sku,
        barcode ?? '',
        item.variant.label?.toLowerCase() ?? '',
      ];
      if (terms.every(
        (term) => haystack.any((field) => field.contains(term)),
      )) {
        otherMatches.add(item);
      }
    }
    return [...skuMatches, ...barcodeMatches, ...otherMatches];
  }

  /// Case-insensitive search over product name, variant SKU, barcode and label.
  /// Open-price products are excluded — they live in the quick-tile palette.
  ///
  /// The query is split into whitespace-separated terms, each of which must
  /// match somewhere in the product's combined text (name, public name, and
  /// every variant's SKU/barcode/label). This makes search order-independent
  /// and cross-field, so "6201 nkn" finds "NKN 6201 2RS".
  ///
  /// The variant label is indexed because compaction moves the model/size/OEM
  /// code out of the product name and into the label; without it, searching a
  /// compacted product by model (e.g. "valve guide beat") would miss it.
  List<Product> search(String query) {
    final sellable = _products.where((p) => p.kind != 'open_price');
    final terms = query.toLowerCase().split(RegExp(r'\s+'))
      ..removeWhere((t) => t.isEmpty);
    if (terms.isEmpty) return sellable.toList();
    return sellable.where((p) {
      final haystack =
          [
            p.name,
            p.publicDisplayName,
            for (final v in p.variants) ...[
              v.sku,
              v.barcode ?? '',
              v.label ?? '',
            ],
          ].join(' ').toLowerCase();
      return terms.every(haystack.contains);
    }).toList();
  }

  /// Find the variant whose barcode exactly matches a scan, if any.
  ({Product product, Variant variant})? findByBarcode(String code) {
    for (final p in _products) {
      for (final v in p.variants) {
        if (v.barcode != null && v.barcode == code) {
          return (product: p, variant: v);
        }
      }
    }
    return null;
  }
}
