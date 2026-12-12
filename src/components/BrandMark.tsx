import { company } from '../data/company';

/** 中聚人力标志。章内镂空已衬白，章外仍透明。 */
export default function BrandMark({
  className = 'h-10 w-auto',
  alt = '',
}: {
  className?: string;
  alt?: string;
}) {
  return <img src={company.logo} alt={alt} className={`shrink-0 object-contain ${className}`} />;
}
