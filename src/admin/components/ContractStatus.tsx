import { STATUS_COLORS, type Contract } from '../types';

export default function ContractStatus({ contract }: { contract: Contract }) {
  const { display_status, status, deleted_at } = contract;
  return (
    <span className="inline-flex flex-wrap gap-1">
      <span className={`badge ${STATUS_COLORS[display_status] ?? ''}`}>{display_status}</span>
      {!deleted_at && status === 'renewed' && display_status !== '已续签' && (
        <span className={`badge ${STATUS_COLORS['已续签']}`}>已续签</span>
      )}
    </span>
  );
}
