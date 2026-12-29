import 'package:flutter/material.dart';

/// Unified flat, compact, outlined visual tokens for Retale POS.
///
/// Every surface (quick-picker tiles, cart rail tabs, buttons, chips, segmented
/// toggles, inputs, and dialogs) shares the same corner radius, 1px outline
/// language, and shadow-free elevation so the register reads as one cohesive UI.
abstract final class PosTheme {
  static const double radius = 6;
  static const double dialogRadius = 10;
  static const BorderRadius borderRadius = BorderRadius.all(
    Radius.circular(radius),
  );
  static const BorderRadius dialogBorderRadius = BorderRadius.all(
    Radius.circular(dialogRadius),
  );

  static BorderSide borderSide(
    ColorScheme scheme, {
    bool active = false,
    bool disabled = false,
  }) => BorderSide(
    color:
        active
            ? scheme.primary
            : disabled
            ? scheme.outlineVariant.withValues(alpha: 0.5)
            : scheme.outlineVariant,
    width: active ? 1.25 : 1,
  );

  static RoundedRectangleBorder outlinedShape(
    ColorScheme scheme, {
    bool active = false,
    bool disabled = false,
  }) => RoundedRectangleBorder(
    borderRadius: borderRadius,
    side: borderSide(scheme, active: active, disabled: disabled),
  );

  static Color activeFill(ColorScheme scheme) =>
      scheme.primaryContainer.withValues(alpha: 0.45);

  static ThemeData light() {
    final scheme = ColorScheme.fromSeed(seedColor: Colors.indigo);
    final outline = borderSide(scheme);
    const rounded = RoundedRectangleBorder(borderRadius: borderRadius);

    return ThemeData(
      colorScheme: scheme,
      useMaterial3: true,
      visualDensity: VisualDensity.compact,
      scaffoldBackgroundColor: scheme.surface,
      dividerColor: scheme.outlineVariant,
      dividerTheme: DividerThemeData(
        color: scheme.outlineVariant,
        thickness: 1,
        space: 1,
      ),
      appBarTheme: AppBarTheme(
        elevation: 0,
        scrolledUnderElevation: 0,
        backgroundColor: scheme.surface,
        surfaceTintColor: Colors.transparent,
        foregroundColor: scheme.onSurface,
      ),
      cardTheme: CardThemeData(
        elevation: 0,
        shadowColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        margin: EdgeInsets.zero,
        color: scheme.surface,
        clipBehavior: Clip.antiAlias,
        shape: outlinedShape(scheme),
      ),
      inputDecorationTheme: InputDecorationTheme(
        isDense: true,
        filled: true,
        fillColor: scheme.surface,
        border: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: outline,
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: outline,
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: BorderSide(color: scheme.primary, width: 1.5),
        ),
        disabledBorder: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: borderSide(scheme, disabled: true),
        ),
        errorBorder: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: BorderSide(color: scheme.error),
        ),
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: borderRadius,
          borderSide: BorderSide(color: scheme.error, width: 1.5),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          elevation: 0,
          shadowColor: Colors.transparent,
          shape: rounded,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          elevation: 0,
          shadowColor: Colors.transparent,
          backgroundColor: scheme.surface,
          foregroundColor: scheme.onSurface,
          shape: rounded,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ).copyWith(
          side: WidgetStateProperty.resolveWith(
            (states) => borderSide(
              scheme,
              disabled: states.contains(WidgetState.disabled),
            ),
          ),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          shape: rounded,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
      iconButtonTheme: IconButtonThemeData(
        style: IconButton.styleFrom(
          shape: rounded,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
      segmentedButtonTheme: SegmentedButtonThemeData(
        style: ButtonStyle(
          elevation: const WidgetStatePropertyAll(0),
          shape: const WidgetStatePropertyAll(rounded),
          side: WidgetStatePropertyAll(outline),
          backgroundColor: WidgetStateProperty.resolveWith(
            (states) =>
                states.contains(WidgetState.selected)
                    ? scheme.primaryContainer
                    : scheme.surface,
          ),
          foregroundColor: WidgetStateProperty.resolveWith(
            (states) =>
                states.contains(WidgetState.selected)
                    ? scheme.onPrimaryContainer
                    : scheme.onSurfaceVariant,
          ),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
      chipTheme: ChipThemeData(
        elevation: 0,
        pressElevation: 0,
        shadowColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        backgroundColor: scheme.surface,
        selectedColor: activeFill(scheme),
        disabledColor: scheme.surfaceContainerLow,
        shape: rounded,
        side: WidgetStateBorderSide.resolveWith(
          (states) => borderSide(
            scheme,
            active: states.contains(WidgetState.selected),
            disabled: states.contains(WidgetState.disabled),
          ),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 0),
        labelPadding: const EdgeInsets.symmetric(horizontal: 4),
      ),
      dialogTheme: DialogThemeData(
        elevation: 2,
        surfaceTintColor: Colors.transparent,
        backgroundColor: scheme.surface,
        shape: RoundedRectangleBorder(
          borderRadius: dialogBorderRadius,
          side: outline,
        ),
      ),
      popupMenuTheme: PopupMenuThemeData(
        elevation: 2,
        surfaceTintColor: Colors.transparent,
        color: scheme.surface,
        shape: outlinedShape(scheme),
      ),
      bottomSheetTheme: BottomSheetThemeData(
        elevation: 0,
        surfaceTintColor: Colors.transparent,
        backgroundColor: scheme.surface,
        shape: RoundedRectangleBorder(
          borderRadius: const BorderRadius.vertical(top: Radius.circular(10)),
          side: outline,
        ),
      ),
    );
  }
}
