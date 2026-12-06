// 扩展：src/ui/extensions/<名字>/install.ts 在的话，挂载前全部装上（登记界面、填材质槽）。
// 开源仓没有 extensions 目录，这里什么都不装；基础版的代码不引用任何扩展。
import.meta.glob('../extensions/*/install.{ts,tsx}', { eager: true });
