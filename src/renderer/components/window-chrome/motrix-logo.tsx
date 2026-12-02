import { ChevronDownIcon } from '@renderer/components/icons'

export function MotrixLogo() {
  return (
    <>
      <img
        alt=""
        data-slot="motrix-menu-logo"
        className="size-[18px] shrink-0"
        src={`${import.meta.env.BASE_URL}mydownloader-icon.png`}
      />
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
    </>
  )
}
