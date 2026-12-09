import SignupPanel from '../components/SignupPanel';
import SignupEntriesList from '../components/SignupEntriesList';
import type { ActivityDetailData } from '../activityTypes';

/**
 * 报名页签：上半部分是报名设置（SignupPanel：链接、二维码、开关、导出），
 * 下半部分直接嵌入报名人员名单（SignupEntriesList）——
 * 有人报名后在这里就能直接看到是谁、什么状态，不用导出 Excel 才能看。
 */
export default function SignupTab({ data, reload }: { data: ActivityDetailData; reload: () => void }) {
  const { activity } = data;
  const canEdit = activity.role !== 'viewer';

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* 左列纵向 flex：宽度走交叉轴拉伸保持满宽，卡片高度用 flex-1 撑满行高 */}
        <div className="lg:col-span-2 flex flex-col [&>.card]:flex-1">
          <SignupPanel
            activityId={activity.id}
            activityTitle={activity.title}
            activityDate={activity.activity_date}
            canEdit={canEdit}
            onChanged={reload}
          />
        </div>
        <div className="flex flex-col gap-4">
          <div className="card flex-1">
            <div className="text-sm font-medium text-slate-700">怎么用</div>
            <ol className="mt-2 space-y-1.5 text-xs leading-5 text-slate-500">
              <li>1. 开启报名，按需要增删字段（只有姓名默认必填）</li>
              <li>2. 生成海报（自带活动说明和报名二维码）发到群里，或直接复制链接</li>
              <li>3. 下方名单里可以直接查看、审核、签到，需要时再导出</li>
            </ol>
            <p className="mt-2 text-[11px] leading-5 text-slate-400">
              链接是"知道就能填"，别贴到公开平台；名单里的手机号默认打码，点「显示完整号码」会记入操作日志。
            </p>
          </div>
          <div className="card flex-1">
            <div className="text-sm font-medium text-slate-700">名额与去重</div>
            <ul className="mt-2 space-y-1.5 text-xs leading-5 text-slate-500">
              <li>· 名额按人扣，不按次扣；一次报多人时每人一行</li>
              <li>· 手机号选填；填了才去重，没填不会互相顶掉</li>
              <li>· 要严格控人，把手机号在字段里勾成必填</li>
            </ul>
          </div>
        </div>
      </div>

      {/* 名单直接嵌在页签里：搜索、审核、签到、删除都在这一处 */}
      <SignupEntriesList activityId={activity.id} onChanged={reload} />
    </div>
  );
}
