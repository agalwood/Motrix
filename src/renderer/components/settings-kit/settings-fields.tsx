import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@renderer/components/ui/form'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectValue,
} from '@renderer/components/ui/select'
import { Switch } from '@renderer/components/ui/switch'
import type { ComponentProps, ReactNode } from 'react'
import type { Control, FieldPath, FieldValues } from 'react-hook-form'
import { SettingsFormRow } from './settings-form-row'
import { SettingsSelectTrigger } from './settings-select-trigger'

interface BaseFieldProps<
  Values extends FieldValues,
  Name extends FieldPath<Values>,
> {
  control: Control<Values>
  name: Name
  label: ReactNode
  description?: ReactNode
  disabled?: boolean
  rowClassName?: string
  ariaLabel?: string
}

function FieldHeading({
  label,
  description,
}: {
  label: ReactNode
  description?: ReactNode
}) {
  if (!description) return <FormLabel>{label}</FormLabel>
  return (
    <div className="space-y-1">
      <FormLabel>{label}</FormLabel>
      <FormDescription className="text-xs">{description}</FormDescription>
    </div>
  )
}

/** 开关型设置字段：封装标签、说明与 Switch 双向绑定。 */
export function SettingsSwitchField<
  Values extends FieldValues,
  Name extends FieldPath<Values>,
>({
  control,
  name,
  label,
  description,
  disabled,
  rowClassName,
  ariaLabel,
  onCheckedChange,
}: BaseFieldProps<Values, Name> & {
  onCheckedChange?: (checked: boolean) => void
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <SettingsFormRow className={rowClassName}>
          <FieldHeading label={label} description={description} />
          <FormControl>
            <Switch
              checked={Boolean(field.value)}
              disabled={disabled}
              aria-label={ariaLabel}
              onCheckedChange={(checked) => {
                field.onChange(checked)
                onCheckedChange?.(checked)
              }}
            />
          </FormControl>
        </SettingsFormRow>
      )}
    />
  )
}

export interface SelectOption<T extends string | number = string | number> {
  value: T
  label: ReactNode
  disabled?: boolean
}

/** 下拉选择型设置字段：统一 Select、SettingsSelectTrigger 与选项列表。 */
export function SettingsSelectField<
  Values extends FieldValues,
  Name extends FieldPath<Values>,
  OptionValue extends string | number = string | number,
>({
  control,
  name,
  label,
  description,
  items,
  disabled,
  rowClassName,
  triggerClassName,
  contentProps,
  ariaLabel,
  onValueChange,
}: BaseFieldProps<Values, Name> & {
  items: ReadonlyArray<SelectOption<OptionValue>>
  triggerClassName?: string
  contentProps?: Omit<ComponentProps<typeof SelectContent>, 'children'>
  onValueChange?: (value: OptionValue) => void
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <SettingsFormRow className={rowClassName}>
          <FieldHeading label={label} description={description} />
          <Select
            items={items as Array<SelectOption<OptionValue>>}
            value={field.value}
            disabled={disabled}
            onValueChange={(value) => {
              if (value !== null) {
                field.onChange(value)
                onValueChange?.(value as unknown as OptionValue)
              }
            }}
          >
            <FormControl>
              <SettingsSelectTrigger
                ref={field.ref}
                onBlur={field.onBlur}
                className={triggerClassName}
                aria-label={ariaLabel}
              >
                <SelectValue />
              </SettingsSelectTrigger>
            </FormControl>
            <SelectContent {...contentProps}>
              <SelectGroup>
                {items.map(
                  ({ label: itemLabel, value, disabled: itemDisabled }) => (
                    <SelectItem
                      key={value}
                      value={value}
                      disabled={itemDisabled}
                    >
                      {itemLabel}
                    </SelectItem>
                  )
                )}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsFormRow>
      )}
    />
  )
}

/** 数值输入型设置字段：统一有限数值格式化、范围约束与右侧输入宽度。 */
export function SettingsNumberField<
  Values extends FieldValues,
  Name extends FieldPath<Values>,
>({
  control,
  name,
  label,
  description,
  disabled,
  rowClassName,
  ariaLabel,
  min,
  max,
  step,
  placeholder,
  inputClassName = 'w-30 h-8',
  suffix,
  footer,
}: BaseFieldProps<Values, Name> & {
  min?: number
  max?: number
  step?: number
  placeholder?: string
  inputClassName?: string
  suffix?: ReactNode
  footer?: ReactNode
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => {
        const input = (
          <FormControl>
            <Input
              {...field}
              type="number"
              min={min}
              max={max}
              step={step}
              placeholder={placeholder}
              disabled={disabled}
              aria-label={ariaLabel}
              className={inputClassName}
              value={Number.isFinite(field.value) ? field.value : ''}
              onChange={(event) => field.onChange(event.target.valueAsNumber)}
            />
          </FormControl>
        )
        const controlNode = suffix ? (
          <div className="flex items-center gap-2">
            {input}
            {suffix}
          </div>
        ) : (
          input
        )
        if (footer) {
          return (
            <FormItem className="space-y-2">
              <div
                className={
                  rowClassName ?? 'flex items-start justify-between gap-4'
                }
              >
                <FieldHeading label={label} description={description} />
                {controlNode}
              </div>
              {footer}
              <FormMessage className="basis-full text-xs" />
            </FormItem>
          )
        }
        return (
          <SettingsFormRow className={rowClassName}>
            <FieldHeading label={label} description={description} />
            {controlNode}
          </SettingsFormRow>
        )
      }}
    />
  )
}
