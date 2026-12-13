/**
 * 让老板从本机挑一个文件（系统的“打开”面板），读成 base64；取消返回 undefined。
 * accept 照 <input type="file"> 的写法，例如 'image/png,image/jpeg,image/webp'。
 */
export function pickFile(accept: string): Promise<{ name: string; type: string; size: number; base64: string } | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('cancel', () => resolve(undefined));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return resolve(undefined);
      const reader = new FileReader();
      reader.onload = () => {
        const url = String(reader.result);
        resolve({ name: file.name, type: file.type, size: file.size, base64: url.slice(url.indexOf(',') + 1) });
      };
      reader.onerror = () => resolve(undefined);
      reader.readAsDataURL(file);
    });
    input.click();
  });
}
