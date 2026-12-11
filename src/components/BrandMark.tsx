import { company } from '../data/company';

/** 中聚人力标志。字是镂空的，会透出所在背景的颜色。 */
export default function BrandMark({
  className = 'h-10 w-auto',
  alt = '',
}: {
  className?: string;
  alt?: string;
}) {
  return <img src={company.logo} alt={alt} className={`shrink-0 object-contain ${className}`} />;
}
