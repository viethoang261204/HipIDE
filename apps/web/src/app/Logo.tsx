/** HipIDE mark (from logoHipIDE.png, background removed); `size` is the height, the mark is about 2.2:1 */
export function Logo({ size = 22, className }: { size?: number; className?: string }) {
  return <img src="/logo-mark.png" alt="HipIDE" height={size} style={{ height: size, width: "auto" }} className={className} draggable={false} />;
}
