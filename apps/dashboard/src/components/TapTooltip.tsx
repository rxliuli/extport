import { type ReactNode, useState } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

// Radix tooltips only open on hover/focus, so touch users could never see the
// details. Control `open` ourselves so a tap (click) opens it too; Radix
// still closes it on outside pointerdown, Escape, or scroll.
export function TapTooltip({
  content,
  className,
  children,
}: {
  content: ReactNode
  className?: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex cursor-default items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
            className,
          )}
          // preventDefault skips Radix's own close-on-pointerdown/click handlers.
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault()
            setOpen(true)
          }}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{content}</TooltipContent>
    </Tooltip>
  )
}
