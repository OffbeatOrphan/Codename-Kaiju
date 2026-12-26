// Base UI's menu, copied in with the shadcn CLI (`shadcn add dropdown-menu`, style base-nova) and restyled with
// Codename: Kaiju's role tokens; only the parts the app uses are kept.
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { cn } from '@/lib/utils';

function DropdownMenu({ ...props }: MenuPrimitive.Root.Props) {
  return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger({ className, ...props }: MenuPrimitive.Trigger.Props) {
  return (
    <MenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      className={cn(
        'inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-sm border border-border-strong bg-surface px-3 text-[14px] font-semibold text-text',
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuContent({
  align = 'end',
  sideOffset = 6,
  className,
  ...props
}: MenuPrimitive.Popup.Props & Pick<MenuPrimitive.Positioner.Props, 'align' | 'sideOffset'>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner className="z-50 outline-none" align={align} sideOffset={sideOffset}>
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(
            'pop min-w-[220px] rounded-md border border-border bg-surface p-1.5 text-text shadow-pop outline-none',
            className,
          )}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

const itemLook =
  'flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-sm px-3 text-[14px] text-text no-underline outline-none data-[highlighted]:bg-raised';

/** A menu entry that is a link (a page address), so it can be opened in a new tab too. The menu closes with it. */
function DropdownMenuLinkItem({ className, ...props }: MenuPrimitive.LinkItem.Props) {
  return (
    <MenuPrimitive.LinkItem
      data-slot="dropdown-menu-item"
      closeOnClick
      className={cn(itemLook, className)}
      {...props}
    />
  );
}

/** A menu entry that does something on this page. */
function DropdownMenuItem({ className, ...props }: MenuPrimitive.Item.Props) {
  return <MenuPrimitive.Item data-slot="dropdown-menu-item" className={cn(itemLook, className)} {...props} />;
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn('mx-3 my-1.5 h-px bg-border', className)} {...props} />;
}

export { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLinkItem, DropdownMenuSeparator };
