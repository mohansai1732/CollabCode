import { forwardRef } from 'react';

function cn(...parts) {
  return parts.filter(Boolean).join(' ');
}

export const Input = forwardRef(function Input(
  {
    label,
    error,
    className,
    labelClassName,
    containerClassName,
    errorClassName,
    id,
    type = 'text',
    ...props
  },
  ref,
) {
  const inputId = id || props.name;

  return (
    <div className={cn('w-full', containerClassName)}>
      {label ? (
        <label htmlFor={inputId} className={cn('mb-2 block text-sm font-medium', labelClassName)}>
          {label}
        </label>
      ) : null}
      <input
        ref={ref}
        id={inputId}
        type={type}
        aria-invalid={!!error}
        className={cn(
          'w-full rounded-lg border border-[#d4d4d8] bg-[#fafafa] px-3 py-2 text-sm text-[#262626] placeholder:text-[#9a9aa0] focus:border-[#262626] focus:bg-[#ffffff] focus:outline-none focus:ring-1 focus:ring-[#262626] disabled:cursor-not-allowed disabled:opacity-60',
          error && 'border-[#dc2626] focus:border-[#dc2626] focus:ring-[#dc2626]',
          className,
        )}
        {...props}
      />
      {error ? (
        <p className={cn('mt-1 text-sm text-[#dc2626]', errorClassName)}>{error}</p>
      ) : null}
    </div>
  );
});
