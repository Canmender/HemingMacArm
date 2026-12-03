/**
 * 「我的身份与回答偏好」设置卡：
 * 让用户自定义姓名、身份、职称/职务与补充偏好说明，随每次日程识别一起带入，
 * 辅助模型精准判断日程与待办归属（本人执行 / 需报名 / 指派他人）。
 */
import { useEffect, useState } from "react";
import { hasUserAiProfile, useUserProfileStore } from "../../store/userProfile.js";

export function UserAiProfileCard() {
  const profile = useUserProfileStore((state) => state.profile);
  const updateProfile = useUserProfileStore((state) => state.updateProfile);
  const resetProfile = useUserProfileStore((state) => state.resetProfile);

  const [name, setName] = useState(profile.name);
  const [identity, setIdentity] = useState(profile.identity);
  const [jobTitle, setJobTitle] = useState(profile.jobTitle);
  const [customPrompt, setCustomPrompt] = useState(profile.customPrompt);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setName(profile.name);
    setIdentity(profile.identity);
    setJobTitle(profile.jobTitle);
    setCustomPrompt(profile.customPrompt);
  }, [profile]);

  const handleSave = () => {
    updateProfile({ name, identity, jobTitle, customPrompt });
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 1800);
  };

  const handleReset = () => {
    resetProfile();
    setSavedNotice(false);
  };

  const configured = hasUserAiProfile(profile);

  return (
    <section className="vm-section" aria-labelledby="vm-ai-profile-heading" data-testid="settings-ai-profile-card">
      <div className="vm-section__head">
        <h3 id="vm-ai-profile-heading" className="vm-section__title">
          我的身份与回答偏好
        </h3>
      </div>
      <div className="vm-card vm-card--flat" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <p className="vm-meta" style={{ margin: 0 }}>
          这些信息会随每次识别一起带入，用于区分「本人执行」「需报名」与「指派他人」的日程和待办。
        </p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "8px" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
            <span className="vm-meta">姓名 / 常用称呼</span>
            <input
              type="text"
              className="vm-input"
              value={name}
              placeholder="例如：张三 / 张老师"
              aria-label="姓名或常用称呼"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
            <span className="vm-meta">身份 / 角色</span>
            <input
              type="text"
              className="vm-input"
              value={identity}
              placeholder="例如：在校大学生 / 班长 / 项目经理"
              aria-label="身份或角色"
              onChange={(e) => setIdentity(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
            <span className="vm-meta">职称 / 职务</span>
            <input
              type="text"
              className="vm-input"
              value={jobTitle}
              placeholder="例如：学习委员 / 副教授 / 高级工程师"
              aria-label="职称或职务"
              onChange={(e) => setJobTitle(e.target.value)}
            />
          </label>
        </div>
        <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
          <span className="vm-meta">补充偏好说明</span>
          <textarea
            rows={3}
            className="vm-input"
            value={customPrompt}
            placeholder="例如：我是金融2601班班长，群里的比赛/讲座通知大多属于需报名或转发给同学，学院直接发给班委的任务由我负责或指派他人。"
            aria-label="补充偏好说明"
            onChange={(e) => setCustomPrompt(e.target.value)}
          />
        </label>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <span className="vm-meta">
            {savedNotice ? "已保存，将在下次识别时生效" : configured ? "已填写" : "尚未填写"}
          </span>
          <div style={{ display: "flex", gap: "6px" }}>
            {configured ? (
              <button type="button" className="vm-btn vm-btn--small" onClick={handleReset}>
                清空
              </button>
            ) : null}
            <button type="button" className="vm-btn vm-btn--small" onClick={handleSave}>
              保存身份
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
