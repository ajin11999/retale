import 'package:flutter_test/flutter_test.dart';
import 'package:retale_pos/widgets/quick_picker_grid.dart';

void main() {
  test('resolveQuickPickerImageUrl resolves API-relative paths and preserves absolute URLs', () {
    expect(
      resolveQuickPickerImageUrl(
        '/product-images/01ABC-thumb.webp',
        apiUrl: 'https://192.168.0.251:8443/',
      ),
      'https://192.168.0.251:8443/product-images/01ABC-thumb.webp',
    );
    expect(
      resolveQuickPickerImageUrl(
        'https://blob.example/thumb.webp',
        apiUrl: 'https://192.168.0.251:8443',
      ),
      'https://blob.example/thumb.webp',
    );
    expect(
      resolveQuickPickerImageUrl(null, apiUrl: 'https://192.168.0.251:8443'),
      isNull,
    );
    expect(
      resolveQuickPickerImageUrl('/product-images/01ABC.webp', apiUrl: ''),
      isNull,
    );
  });
}
