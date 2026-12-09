function cn(...parts) {
  return parts.filter(Boolean).join(' ');
}

const variantClasses = {
  default: 'bg-[#262626] text-white hover:bg-[#3f3f46] shadow-xs',
  primary: 'bg-[#262626] text-white hover:bg-[#3f3f46] shadow-xs',
  secondary: 'bg-[#f4f4f6] text-[#262626] hover:bg-[#e7e7ec] border border-[#d4d4d8] shadow-xs',
  ghost: 'bg-transparent text-[#525252] hover:bg-[#ebebef] hover:text-[#262626]',
  outline: 'border border-[#d4d4d8] bg-[#ffffff] text-[#262626] hover:border-[#71717a] hover:bg-[#f4f4f6] shadow-xs',
};

const sizeClasses = {
  default: 'h-9 px-4 py-2 text-sm rounded-md',
  lg: 'h-11 px-6 text-base rounded-lg',
  sm: 'h-8 px-3 text-sm rounded-md',
};

export function Button({
  className,
  variant = 'default',
  size = 'default',
  type = 'button',
  disabled,
  children,
  ...props
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      className={cn(
        'inline-flex items-center justify-center gap-2 font-medium transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#262626] disabled:pointer-events-none disabled:opacity-50',
        variantClasses[variant] || variantClasses.default,
        sizeClasses[size] || sizeClasses.default,
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}
