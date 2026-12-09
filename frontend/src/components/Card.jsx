function cn(...parts) {
  return parts.filter(Boolean).join(' ');
}

export function Card({
  className,
  children,
  glass = false,
  hover = false,
  ...props
}) {
  return (
    <div
      className={cn(
        'rounded-xl border border-[#e2e2e6] bg-[#ffffff] text-[#262626] shadow-xs',

        glass && 'backdrop-blur-xl bg-[#ffffff]/95 border-[#e2e2e6]',

        hover && 'hover:bg-[#ffffff] hover:border-[#b4b4bc] hover:shadow-[0_10px_28px_rgba(0,0,0,0.06)] transition-all duration-300',

        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function CardHeader({ className, children, ...props }) {
  return (
    <div className={cn('border-b border-[#e2e2e6] px-6 pb-4 pt-6', className)} {...props}>
      {children}
    </div>
  );
}

export function CardTitle({ className, children, ...props }) {
  return (
    <h2 className={cn('text-lg font-semibold leading-none text-[#262626]', className)} {...props}>
      {children}
    </h2>
  );
}

export function CardDescription({ className, children, ...props }) {
  return (
    <p className={cn('mt-2 text-sm text-[#525252]', className)} {...props}>
      {children}
    </p>
  );
}

export function CardContent({ className, children, ...props }) {
  return (
    <div className={cn('p-6', className)} {...props}>
      {children}
    </div>
  );
}
