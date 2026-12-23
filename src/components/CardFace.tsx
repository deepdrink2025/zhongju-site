import type { ReactNode } from 'react';
import { company } from '../data/company';
import Icon from './Icon';

const SEAL = '#B51D25';

interface CardFaceProps {
  name: string;
  title: string;
  bio?: string;
  avatar?: string;
  phone?: string;
  wechat?: string;
  interactive?: boolean;
  onWechat?: () => void;
  children?: ReactNode;
}

export default function CardFace({
  name,
  title,
  bio,
  avatar,
  phone,
  wechat,
  interactive = false,
  onWechat,
  children,
}: CardFaceProps) {
  const displayName = name.trim() || '您的姓名';
  const displayTitle = title.trim() || '业务顾问';
  const displayPhone = phone?.trim() || '';
  const displayWechat = wechat?.trim() || displayPhone;

  return (
    <div className="overflow-hidden rounded-[28px] bg-white shadow-card-hover">
      <div className="px-6 pt-6">
        <div className="flex items-center gap-3">
          <img src={company.logo} alt="" className="h-12 w-auto" />
          <div>
            <p className="text-[22px] font-bold leading-none text-neutral-900">{company.brandText}</p>
            <p className="mt-1.5 text-[11px] font-medium tracking-[0.28em] text-neutral-400">
              ZHONGJU HR
            </p>
          </div>
        </div>
        <div className="relative mt-4 h-px bg-[#E6E1DA]">
          <span
            className="absolute left-1/2 top-1/2 h-[3px] w-12 -translate-x-1/2 -translate-y-1/2"
            style={{ backgroundColor: SEAL }}
          />
        </div>
      </div>

      <div className="flex flex-col items-center px-6 pt-8">
        <div className="rounded-full p-[5px]" style={{ border: `2px solid ${SEAL}` }}>
          <span
            className="flex h-[108px] w-[108px] items-center justify-center overflow-hidden rounded-full bg-neutral-100 text-4xl font-bold"
            style={{ color: SEAL }}
          >
            {avatar ? (
              <img src={avatar} alt={displayName} className="h-full w-full object-cover" />
            ) : (
              displayName.charAt(0)
            )}
          </span>
        </div>
        <h1 className="mt-4 text-[32px] font-bold tracking-wide text-neutral-900">{displayName}</h1>
        <p
          className="mt-2 inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-sm font-medium text-white"
          style={{ backgroundColor: SEAL }}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-white" />
          {displayTitle}
        </p>
        <p className="mt-3 text-sm text-neutral-400">{company.fullName}</p>
        {bio?.trim() && (
          <p className="mt-2 text-center text-sm leading-relaxed text-neutral-500">{bio.trim()}</p>
        )}
      </div>

      {(displayPhone || displayWechat) && (
        <div className="mx-5 mt-6 overflow-hidden rounded-2xl border border-[#ECEFF2] bg-[#F6F8FA]">
          {displayPhone &&
            (interactive ? (
              <a href={`tel:${displayPhone}`} className="flex items-center gap-3 px-4 py-3.5">
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white"
                  style={{ backgroundColor: SEAL }}
                >
                  <Icon name="phone" className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1 text-lg font-bold text-neutral-900">{displayPhone}</span>
                <span className="text-sm text-neutral-400">电话</span>
              </a>
            ) : (
              <div className="flex items-center gap-3 px-4 py-3.5">
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white"
                  style={{ backgroundColor: SEAL }}
                >
                  <Icon name="phone" className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1 text-lg font-bold text-neutral-900">{displayPhone}</span>
                <span className="text-sm text-neutral-400">电话</span>
              </div>
            ))}
          {displayPhone && displayWechat && <div className="mx-4 h-px bg-[#E8ECF0]" />}
          {displayWechat &&
            (interactive ? (
              <button
                type="button"
                onClick={onWechat}
                className="flex w-full items-center gap-3 px-4 py-3.5 text-left"
              >
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white"
                  style={{ backgroundColor: SEAL }}
                >
                  <Icon name="wechat" className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1 text-lg font-bold text-neutral-900">{displayWechat}</span>
                <span className="text-sm text-neutral-400">微信</span>
              </button>
            ) : (
              <div className="flex items-center gap-3 px-4 py-3.5">
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white"
                  style={{ backgroundColor: SEAL }}
                >
                  <Icon name="wechat" className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1 text-lg font-bold text-neutral-900">{displayWechat}</span>
                <span className="text-sm text-neutral-400">微信</span>
              </div>
            ))}
        </div>
      )}

      {children}
      <div className="mt-6 h-1.5" style={{ backgroundColor: SEAL }} />
    </div>
  );
}
