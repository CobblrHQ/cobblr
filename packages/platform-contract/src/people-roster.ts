export interface WorkAccess {
  status: "sign_in" | "clock_only" | "left" | "disabled";
  can_sign_in: boolean;
  can_assign: boolean;
  can_clock: boolean;
}

export function workAccess(person: { member: boolean; user_id: string | null; active: boolean | null; archived: boolean }): WorkAccess {
  const left = person.archived || (!!person.user_id && !person.member);
  const disabled = !!person.user_id && person.member && person.active !== true;
  return {
    status: left ? "left" : disabled ? "disabled" : person.member ? "sign_in" : "clock_only",
    can_sign_in: person.member && person.active === true && !left,
    can_assign: !left && !disabled,
    can_clock: !left && !disabled,
  };
}
