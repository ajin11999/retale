class QuickPickerLayout {
  const QuickPickerLayout({required this.posId, required this.groups});

  final String posId;
  final List<QuickPickGroup> groups;

  bool get hasItems => groups.any((group) => group.items.isNotEmpty);

  String? get defaultGroupKey {
    for (final group in groups) {
      if (group.key == 'top_daily' && group.items.isNotEmpty) return group.key;
    }
    for (final group in groups) {
      if (group.items.isNotEmpty) return group.key;
    }
    return groups.firstOrNull?.key;
  }

  factory QuickPickerLayout.fromJson(Map<String, dynamic> json) =>
      QuickPickerLayout(
        posId: json['posId'] as String,
        groups: (json['groups'] as List<dynamic>)
            .map(
              (group) => QuickPickGroup.fromJson(group as Map<String, dynamic>),
            )
            .toList(growable: false),
      );
}

class QuickPickGroup {
  const QuickPickGroup({
    required this.key,
    required this.labelEn,
    required this.labelId,
    required this.items,
    this.sections = const [],
  });

  final String key;
  final String labelEn;
  final String labelId;
  final List<QuickPickItem> items;
  final List<QuickPickSection> sections;

  String labelFor(String locale) => locale == 'id' ? labelId : labelEn;

  factory QuickPickGroup.fromJson(Map<String, dynamic> json) => QuickPickGroup(
    key: json['key'] as String,
    labelEn: json['labelEn'] as String,
    labelId: json['labelId'] as String,
    sections: (json['sections'] as List<dynamic>? ?? const [])
        .map(
          (section) =>
              QuickPickSection.fromJson(section as Map<String, dynamic>),
        )
        .toList(growable: false),
    items: (json['items'] as List<dynamic>)
        .map((item) => QuickPickItem.fromJson(item as Map<String, dynamic>))
        .toList(growable: false),
  );
}

class QuickPickSection {
  const QuickPickSection({required this.label, required this.variantIds});

  final String label;
  final Set<String> variantIds;

  factory QuickPickSection.fromJson(Map<String, dynamic> json) =>
      QuickPickSection(
        label: json['label'] as String,
        variantIds:
            (json['variantIds'] as List<dynamic>).cast<String>().toSet(),
      );
}

class QuickPickItem {
  const QuickPickItem({
    required this.variantId,
    required this.displayStyle,
    required this.tileLabel,
    required this.productName,
    required this.variantLabel,
    required this.priceMinor,
    required this.thumbnailUrl,
  });

  final String variantId;
  final String displayStyle;
  final String? tileLabel;
  final String productName;
  final String? variantLabel;
  final num priceMinor;
  final String? thumbnailUrl;

  factory QuickPickItem.fromJson(Map<String, dynamic> json) {
    final variant = json['variant'] as Map<String, dynamic>;
    return QuickPickItem(
      variantId: json['variantId'] as String,
      displayStyle: json['displayStyle'] as String,
      tileLabel: json['tileLabel'] as String?,
      productName: variant['productName'] as String,
      variantLabel: variant['label'] as String?,
      priceMinor: variant['priceMinor'] as num,
      thumbnailUrl: variant['thumbnailUrl'] as String?,
    );
  }
}
