import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../models/quick_picker.dart';

/// The last downloaded layout for one register on one API endpoint.
class QuickPickerCache {
  const QuickPickerCache({required this.endpoint, required this.posId});

  final String endpoint;
  final String posId;

  String get _key => 'quick_picker_v1:${jsonEncode([endpoint, posId])}';

  Future<QuickPickerLayout?> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null) return null;
    try {
      final layout = QuickPickerLayout.fromJson(
        jsonDecode(raw) as Map<String, dynamic>,
      );
      return layout.posId == posId ? layout : null;
    } on FormatException {
      return null;
    } on TypeError {
      return null;
    }
  }

  Future<void> save(Map<String, dynamic> json) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_key, jsonEncode(json));
  }
}
