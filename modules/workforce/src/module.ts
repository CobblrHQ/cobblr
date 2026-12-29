// workforce: who works here, who is on the clock and where their hours went.
//
// A job shop's people: crews, shifts, pay codes, skills with expiry dates, a
// clock (badge, employee number and PIN, or a signed-in phone), and the hours
// a payroll file is made from. Time on operations arrives as an event, so
// this module never imports the one that records the work.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "workforce",
  version: "0.1.1",
  displayName: "Workforce",
  description:
    "Keep your people, crews, shifts and certificates, let them clock in and out, and see hours, overtime and a payroll file.",
  icon: "hard-hat",
  band: "stock",
  autoEnable: false,

  schema: {
    tablePrefix: "workforce_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  provides: {
    entityKinds: [
      {
        id: "workforce:worker",
        createEndpoint: "/workers",
        updateEndpoint: "/workers/{id}",
        deleteEndpoint: "/workers/{id}",
        deleteBy: "admin",
        displayName: "Worker",
        displayNamePlural: "Workers",
        icon: "hard-hat",
        profile: "digital-record",
        fields: [
          // Read from the person on the people list: give person_id to pick one, or a name to add one.
          { name: "name", type: "text", role: "title" },
          { name: "person_id", type: "text" },
          { name: "employee_no", type: "text", fieldRole: "identifier" },
          // Written by admins, read by admins: never exposed to other readers.
          { name: "badge_code", type: "text" },
          { name: "user_id", type: "text" },
          { name: "crew_id", type: "text" },
          { name: "shift_id", type: "text" },
          { name: "default_pay_code_id", type: "text" },
          { name: "active", type: "boolean" },
          { name: "notes", type: "text", role: "summary" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "person_id", "employee_no", "active", "crew_id", "shift_id", "default_pay_code_id", "notes", "metadata"],
        detailRoute: "/workforce/workers/{id}",
        getEndpoint: "/workers/{id}",
      },
    ],
  },

  exposes: {
    actions: [
      {
        group: "make",
        // UI-SCREEN: /station/work-centre/:name (the badge box)
        id: "workforce:identify",
        changes: "records",
        runBy: "member",
        examples: ["who is this badge"],
        label: "Identify a worker",
        description:
          "Say who is at a station from a badge scan, or an employee number with its PIN. Answers the worker, their crew and their current skills.",
        scope: "workspace",
        invokeHandler: "workforce.identify",
        argsSchema: {
          badge: { label: "Badge code", type: "text" },
          employee_no: { label: "Employee number", type: "text" },
          pin: { label: "PIN, with an employee number", type: "text" },
        },
      },
      {
        group: "make",
        // UI-REACH: builds asks it when an operation is started
        id: "workforce:check-skill",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["is Dana certified for the powder booth"],
        label: "Check a skill",
        description:
          "Say whether a worker (or the worker linked to a login) holds a skill today, and if not, why.",
        scope: "workspace",
        invokeHandler: "workforce.check-skill",
        argsSchema: {
          worker_id: { label: "Worker id", type: "text", oneOf: "who" },
          user_id: { label: "Or the login id of the worker", type: "text", oneOf: "who" },
          skill: { label: "Skill name", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /workforce (Today tab)
        id: "workforce:clock-in",
        changes: "records",
        runBy: "member",
        examples: ["clock Dana in"],
        label: "Clock in",
        description:
          "Clock a worker in. Refused if they are already clocked in.",
        scope: "workspace",
        invokeHandler: "workforce.clock-in",
        argsSchema: {
          worker_id: { label: "Worker id", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
          badge: { label: "Badge code", type: "text" },
          employee_no: { label: "Employee number", type: "text" },
          pin: { label: "PIN, with an employee number", type: "text" },
          pay_code_id: { label: "Pay code id", type: "text" },
          note: { label: "Note", type: "text" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /workforce (Today tab)
        id: "workforce:clock-out",
        changes: "records",
        runBy: "member",
        examples: ["clock Dana out"],
        label: "Clock out",
        description:
          "Clock a worker out.",
        scope: "workspace",
        invokeHandler: "workforce.clock-out",
        argsSchema: {
          worker_id: { label: "Worker id", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
          badge: { label: "Badge code", type: "text" },
          employee_no: { label: "Employee number", type: "text" },
          pin: { label: "PIN, with an employee number", type: "text" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /workforce/hours (Correct)
        id: "workforce:correct-clock",
        changes: "records",
        // ADMIN-ONLY: changes another person's hours that pay is made from.
        runBy: "admin",
        examples: ["fix Dana's clock out to 15:30 yesterday"],
        label: "Correct a clock entry",
        description:
          "Change the times or pay code of a clock entry. The old values and the reason are kept.",
        scope: "workspace",
        invokeHandler: "workforce.correct-clock",
        argsSchema: {
          entry_id: { label: "Clock entry id", type: "text", required: true },
          clocked_in_at: { label: "Clocked in (ISO date and time with offset)", type: "text" },
          clocked_out_at: { label: "Clocked out (ISO date and time with offset)", type: "text" },
          pay_code_id: { label: "Pay code id", type: "text" },
          reason: { label: "Why", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /workforce/hours
        id: "workforce:hours",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["how many hours did each person work last week"],
        label: "Read hours",
        description:
          "Hours per worker per day for a period: clocked, on operations, unaccounted, overtime, by pay code, and the entries still open.",
        scope: "workspace",
        invokeHandler: "workforce.hours",
        argsSchema: {
          from: { label: "First day", type: "date", required: true },
          to: { label: "Last day", type: "date", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:setup",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["what shifts do we have"],
        label: "Read crews, shifts and pay codes",
        description:
          "List the crews, shifts, pay codes and overtime rules.",
        scope: "workspace",
        invokeHandler: "workforce.setup",
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/workers (Save PIN)
        id: "workforce:set-pin",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["set Dana's PIN"],
        label: "Set a worker's PIN",
        description:
          "Set the 4 to 8 digit PIN a worker types with their employee number.",
        scope: "workspace",
        invokeHandler: "workforce.set-pin",
        argsSchema: {
          worker_id: { label: "Worker id", type: "text", required: true },
          pin: { label: "New PIN", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/workers (skills)
        id: "workforce:add-skill",
        changes: "records",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["Dana passed the forklift course, valid to next June"],
        label: "Add or renew a skill",
        description:
          "Record that a worker holds a skill or certificate, with when it was issued and when it expires. Adding one they have renews it.",
        scope: "workspace",
        invokeHandler: "workforce.add-skill",
        argsSchema: {
          worker_id: { label: "Worker id", type: "text", required: true },
          skill: { label: "Skill name", type: "text", required: true },
          issued_on: { label: "Issued on", type: "date" },
          expires_on: { label: "Expires on", type: "date" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/workers (skills)
        id: "workforce:remove-skill",
        changes: "records",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["remove Dana's forklift certificate"],
        label: "Remove a skill",
        description:
          "Remove a skill from a worker.",
        scope: "workspace",
        invokeHandler: "workforce.remove-skill",
        argsSchema: {
          skill_id: { label: "Skill id", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:save-crew",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["add a crew called Night"],
        label: "Add or change a crew",
        description:
          "Add a crew, or change one by its id.",
        scope: "workspace",
        invokeHandler: "workforce.save-crew",
        argsSchema: {
          id: { label: "Crew id, to change one", type: "text", oneOf: "crew" },
          name: { label: "Name, for a new crew", type: "text", oneOf: "crew" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:remove-crew",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["remove the Night crew"],
        label: "Remove a crew",
        description:
          "Remove a crew. Its workers stay, with no crew.",
        scope: "workspace",
        invokeHandler: "workforce.remove-crew",
        argsSchema: {
          id: { label: "Crew id", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:save-shift",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["add a day shift from 07:00 to 15:30"],
        label: "Add or change a shift",
        description:
          "Add a shift, or change one by its id. An end before the start is an overnight shift.",
        scope: "workspace",
        invokeHandler: "workforce.save-shift",
        argsSchema: {
          id: { label: "Shift id, to change one", type: "text" },
          name: { label: "Name", type: "text" },
          start_time: { label: "Starts (HH:MM)", type: "text" },
          end_time: { label: "Ends (HH:MM)", type: "text" },
          unpaid_break_minutes: { label: "Unpaid break, in minutes", type: "number" },
          days: { label: "Days, 0 is Sunday", type: "list" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:remove-shift",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["remove the night shift"],
        label: "Remove a shift",
        description:
          "Remove a shift. Its workers stay, with no shift.",
        scope: "workspace",
        invokeHandler: "workforce.remove-shift",
        argsSchema: {
          id: { label: "Shift id", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:save-pay-code",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["add a pay code OT at 1.5"],
        label: "Add or change a pay code",
        description:
          "Add a pay code, or change one by its id.",
        scope: "workspace",
        invokeHandler: "workforce.save-pay-code",
        argsSchema: {
          id: { label: "Pay code id, to change one", type: "text" },
          code: { label: "Code", type: "text" },
          name: { label: "Name", type: "text" },
          multiplier: { label: "Pay multiplier", type: "number" },
          archived: { label: "Retired", type: "boolean" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:remove-pay-code",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["retire the old holiday pay code"],
        label: "Retire a pay code",
        description:
          "Retire a pay code. Past hours keep it.",
        scope: "workspace",
        invokeHandler: "workforce.remove-pay-code",
        argsSchema: {
          id: { label: "Pay code id", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /workforce/setup
        id: "workforce:update-settings",
        changes: "workspace",
        // ADMIN-ONLY: a manager's record of the crew and its pay rules; the Workforce page offers it to admins only.
        runBy: "admin",
        examples: ["start overtime after 10 hours a day"],
        label: "Change the overtime rules",
        description:
          "Change when overtime starts each day and week, the first day of the week, and the pay code overtime is listed under.",
        scope: "workspace",
        invokeHandler: "workforce.update-settings",
        argsSchema: {
          daily_overtime_after_minutes: { label: "Daily overtime after, in minutes (empty for none)", type: "number" },
          weekly_overtime_after_minutes: { label: "Weekly overtime after, in minutes (empty for none)", type: "number" },
          week_starts_on: { label: "Week starts on, 0 is Sunday", type: "number" },
          overtime_pay_code_id: { label: "Overtime pay code id", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: an event handler, so there is no sentence a person says to run it.
        // NO-PHRASING: fired by the builds.operation.time_logged event, which carries everything it records.
        group: "make",
        id: "workforce:record-operation-time",
        changes: "records",
        runBy: "member",
        label: "Record time on an operation",
        description:
          "Add the minutes a finished operation took to the worker's day. Fired by builds.operation.time_logged; counts once per event. Args: none (reads the event).",
        invokeHandler: "workforce.record-operation-time",
        appliesTo: { kinds: ["builds:build"] },
        argsSchema: {},
        userInvokable: false,
        wireOnly: true,
      },
    ],
  },

  subscribes: ["builds.operation.time_logged"],

  contributes: {
    wires: [
      {
        source_kind: "builds:build",
        action_id: "workforce:record-operation-time",
        trigger_type: "event",
        trigger_event: "builds.operation.time_logged",
      },
    ],
  },
});
