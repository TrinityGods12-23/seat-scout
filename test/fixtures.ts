// A row trimmed from a real ASU response (CSE 100, Spring 2026).
export function asuRow(over: { term?: string; nbr?: string; cap?: number; taken?: number; reserved?: string; deadline?: string; status?: string; groups?: [cap: number, taken: number][] } = {}) {
  return {
    CLAS: {
      STRM: over.term ?? "2271", CLASSNBR: over.nbr ?? "12440", SUBJECT: "CSE", CATALOGNBR: "100",
      TITLE: "Prin of Programming with C++", COURSETITLELONG: "Principles of Programming with C++", DESCR2: "Lecture",
      CLASSSTAT: over.status ?? "A", ENRLTOT: "71", ENRLCAP: "125", HASACTIVERESERVEDSEATS: over.reserved ?? "N",
      ENROLLDEADLINE: over.deadline ?? "2099-01-18 00:00:00.0", ENDDATE: "2099-05-01 00:00:00.0",
      INSTRUCTORSLIST: ["Soumya Indela"], MEETINGDATES: [["1/12/2026", "5/1/2026"]],
      STARTTIMES: ["3:00 PM"], ENDTIMES: ["4:15 PM"],
    },
    DAYLIST: ["T Th"],
    LOCATIONBUILDING: [{ NAME: "Tempe - PSH152" }],
    reservedSeatsInfo: over.groups?.map(([ENRL_CAP, ENRL_TOT], i) => ({ ENRL_CAP, ENRL_TOT, RSRV_CAP_NBR: 101 + i })),
    seatInfo: { ENRL_CAP: over.cap ?? 125, ENRL_TOT: over.taken ?? 71 },
  };
}
