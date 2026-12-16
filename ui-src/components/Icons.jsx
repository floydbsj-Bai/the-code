import { getFrozenIconSpec } from '../lib/icons.js';

export function FrozenIcon({ name, size = 16, className = '', ...rest }) {
  const spec = getFrozenIconSpec(name);
  if (!spec) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox={spec.viewBox}
      fill="none"
      stroke="none"
      data-frozen-icon={spec.id}
      class={className || undefined}
      aria-hidden="true"
      {...rest}
    >
      {spec.elements.map((el, idx) => {
        const { tag: Tag, ...attrs } = el;
        return <Tag key={idx} {...attrs} />;
      })}
    </svg>
  );
}

export function Icon({ id, size, className = '', ...rest }) {
  const frozen = getFrozenIconSpec(id);
  if (frozen) {
    return <FrozenIcon name={frozen.id} size={size ?? 16} className={className} {...rest} />;
  }
  return (
    <svg class={className || undefined} aria-hidden="true" {...rest}>
      <use href={`#${id}`} />
    </svg>
  );
}
