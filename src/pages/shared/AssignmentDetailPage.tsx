// @ts-nocheck — pre-existing schema/typegen mismatch (LMS tables not in DB); unblocks build.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/hooks/useAuth';
import { useSubmissions } from '@/hooks/useAssignments';
import {
  useAssignmentQuestions, QUESTION_TYPE_LABELS, isChoiceQuestion,
  type QuestionType, type QuizOption, type QuizQuestion,
} from '@/hooks/useAssignmentQuiz';
import { PageHeader } from '@/components/shared/PageHeader';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from 'sonner';
import {
  ArrowDown, ArrowLeft, ArrowUp, BookOpen, Calendar, CheckCircle, CheckCircle2, ClipboardCheck,
  ListChecks, Loader2, Lock, Plus, Trash2, Users, XCircle,
} from 'lucide-react';

type DraftQuestion = {
  key: string;
  question_type: QuestionType;
  prompt: string;
  points: string;
  options: QuizOption[];
  correct_option_ids: string[];
  accepted: string;
};

const newId = () => crypto.randomUUID().slice(0, 8);

const blankQuestion = (question_type: QuestionType = 'single_choice'): DraftQuestion => ({
  key: newId(),
  question_type,
  prompt: '',
  points: '1',
  options: isChoiceQuestion(question_type) ? [{ id: newId(), text: '' }, { id: newId(), text: '' }] : [],
  correct_option_ids: [],
  accepted: '',
});

const toDraft = (q: QuizQuestion): DraftQuestion => ({
  key: q.id,
  question_type: q.question_type,
  prompt: q.prompt,
  points: String(q.points),
  options: q.options || [],
  correct_option_ids: q.correct_option_ids || [],
  accepted: (q.accepted_answers || []).join('\n'),
});

function QuestionEditor({ initial, onSave, onCancel }: {
  initial: QuizQuestion[];
  onSave: (questions: any[]) => Promise<void>;
  onCancel?: () => void;
}) {
  const [drafts, setDrafts] = useState<DraftQuestion[]>(() => (initial.length ? initial.map(toDraft) : [blankQuestion()]));
  const [saving, setSaving] = useState(false);

  const update = (key: string, patch: Partial<DraftQuestion>) =>
    setDrafts(ds => ds.map(d => (d.key === key ? { ...d, ...patch } : d)));

  const move = (index: number, delta: number) =>
    setDrafts(ds => {
      const next = [...ds];
      const [item] = next.splice(index, 1);
      next.splice(index + delta, 0, item);
      return next;
    });

  const changeType = (d: DraftQuestion, question_type: QuestionType) => {
    const choice = isChoiceQuestion(question_type);
    update(d.key, {
      question_type,
      options: choice ? (d.options.length ? d.options : blankQuestion(question_type).options) : [],
      correct_option_ids: choice ? (question_type === 'single_choice' ? d.correct_option_ids.slice(0, 1) : d.correct_option_ids) : [],
    });
  };

  const toggleCorrect = (d: DraftQuestion, optionId: string) => {
    const on = d.correct_option_ids.includes(optionId);
    const correct_option_ids = d.question_type === 'single_choice'
      ? [optionId]
      : on ? d.correct_option_ids.filter(x => x !== optionId) : [...d.correct_option_ids, optionId];
    update(d.key, { correct_option_ids });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(drafts.map(d => ({
        question_type: d.question_type,
        prompt: d.prompt,
        points: Number(d.points) || 1,
        options: d.options,
        correct_option_ids: d.correct_option_ids,
        accepted_answers: d.accepted.split('\n').map(s => s.trim()).filter(Boolean),
      })));
      toast.success('Questions saved');
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  const total = drafts.reduce((sum, d) => sum + (Number(d.points) || 0), 0);

  return (
    <div className="space-y-4">
      {drafts.map((d, index) => (
        <div key={d.key} className="rounded-lg border border-border p-4 space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <p className="font-medium mr-auto">Question {index + 1}</p>
            <div className="w-64">
              <Label className="text-xs">Type</Label>
              <Select value={d.question_type} onValueChange={v => changeType(d, v as QuestionType)}>
                <SelectTrigger className="mt-1 h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(Object.keys(QUESTION_TYPE_LABELS) as QuestionType[]).map(t => (
                    <SelectItem key={t} value={t}>{QUESTION_TYPE_LABELS[t]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="w-20">
              <Label className="text-xs">Points</Label>
              <Input type="number" min={1} value={d.points} onChange={e => update(d.key, { points: e.target.value })} className="mt-1 h-9" />
            </div>
            <Button type="button" size="icon" variant="ghost" className="h-9 w-9" disabled={index === 0} onClick={() => move(index, -1)} aria-label="Move up">
              <ArrowUp className="h-4 w-4" />
            </Button>
            <Button type="button" size="icon" variant="ghost" className="h-9 w-9" disabled={index === drafts.length - 1} onClick={() => move(index, 1)} aria-label="Move down">
              <ArrowDown className="h-4 w-4" />
            </Button>
            <Button type="button" size="icon" variant="ghost" className="h-9 w-9 text-destructive" onClick={() => setDrafts(ds => ds.filter(x => x.key !== d.key))} aria-label="Remove question">
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>

          <Textarea value={d.prompt} onChange={e => update(d.key, { prompt: e.target.value })} rows={2} placeholder="Write the question..." />

          {isChoiceQuestion(d.question_type) && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Tick the correct {d.question_type === 'single_choice' ? 'option' : 'options (students must pick exactly these for the marks)'}.
              </p>
              {d.options.map(option => (
                <div key={option.id} className="flex items-center gap-2">
                  <Checkbox
                    checked={d.correct_option_ids.includes(option.id)}
                    onCheckedChange={() => toggleCorrect(d, option.id)}
                    aria-label="Correct answer"
                  />
                  <Input
                    value={option.text}
                    onChange={e => update(d.key, { options: d.options.map(o => (o.id === option.id ? { ...o, text: e.target.value } : o)) })}
                    placeholder="Option text"
                    className="h-9"
                  />
                  <Button
                    type="button" size="icon" variant="ghost" className="h-9 w-9 shrink-0"
                    disabled={d.options.length <= 2}
                    onClick={() => update(d.key, {
                      options: d.options.filter(o => o.id !== option.id),
                      correct_option_ids: d.correct_option_ids.filter(x => x !== option.id),
                    })}
                    aria-label="Remove option"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
              <Button type="button" size="sm" variant="outline" onClick={() => update(d.key, { options: [...d.options, { id: newId(), text: '' }] })}>
                <Plus className="h-3.5 w-3.5 mr-1" />Add option
              </Button>
            </div>
          )}

          {d.question_type === 'short_answer' && (
            <div>
              <Label className="text-xs">Accepted answers (one per line)</Label>
              <Textarea value={d.accepted} onChange={e => update(d.key, { accepted: e.target.value })} rows={2} className="mt-1" placeholder="e.g. Abuja" />
              <p className="text-xs text-muted-foreground mt-1">Capitals and extra spaces are ignored. Leave empty to mark every answer yourself.</p>
            </div>
          )}

          {d.question_type === 'long_answer' && (
            <p className="text-xs text-muted-foreground">You'll mark this answer yourself after students submit.</p>
          )}
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => setDrafts(ds => [...ds, blankQuestion()])}>
          <Plus className="h-4 w-4 mr-1" />Add question
        </Button>
        <span className="text-sm text-muted-foreground mr-auto">Total: {total} points</span>
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
        <Button type="button" onClick={handleSave} disabled={saving}>
          {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}Save questions
        </Button>
      </div>
    </div>
  );
}

function AnswerKey({ question }: { question: QuizQuestion }) {
  if (isChoiceQuestion(question.question_type)) {
    return (
      <ul className="mt-2 space-y-1">
        {question.options.map(o => {
          const correct = question.correct_option_ids?.includes(o.id);
          return (
            <li key={o.id} className={`flex items-center gap-2 text-sm ${correct ? 'text-success font-medium' : 'text-muted-foreground'}`}>
              {correct ? <CheckCircle2 className="h-4 w-4" /> : <span className="h-4 w-4 rounded-full border border-border" />}
              {o.text}
            </li>
          );
        })}
      </ul>
    );
  }
  if (question.question_type === 'short_answer') {
    return (
      <p className="mt-2 text-sm text-muted-foreground">
        {question.accepted_answers?.length ? `Accepted: ${question.accepted_answers.join(', ')}` : 'Marked by the tutor'}
      </p>
    );
  }
  return <p className="mt-2 text-sm text-muted-foreground">Marked by the tutor</p>;
}

function QuestionsSection({ assignment, questions, submissionCount, canGrade, saveQuestions, releaseResults }: {
  assignment: any;
  questions: QuizQuestion[];
  submissionCount: number;
  canGrade: boolean;
  saveQuestions: (questions: any[]) => Promise<void>;
  releaseResults: () => Promise<{ graded: number; awaiting_marking: number }>;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const locked = submissionCount > 0;
  const released = Boolean(assignment.results_released_at);

  const handleRelease = async () => {
    setReleasing(true);
    try {
      const result = await releaseResults();
      toast.success(result.awaiting_marking
        ? `Results released to ${result.graded} student(s). ${result.awaiting_marking} more will get theirs once you finish marking.`
        : `Results released to ${result.graded} student(s)`);
      setConfirmRelease(false);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReleasing(false);
    }
  };

  if (!questions.length && !canGrade) return null;

  return (
    <div className="rounded-lg border border-border p-5 mb-6">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <h3 className="font-semibold flex items-center gap-2"><ListChecks className="h-4 w-4" />Questions</h3>
          <p className="text-sm text-muted-foreground">
            {questions.length
              ? `${questions.length} question(s), ${questions.reduce((s, q) => s + q.points, 0)} points. Students get one attempt.`
              : 'Add multiple-choice or written questions, or leave empty for a single text, image or link submission.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {questions.length > 0 && (
            released ? (
              <Badge variant="outline" className="bg-success/15 text-success border-success/30">
                Results released {new Date(assignment.results_released_at).toLocaleDateString('en-NG')}
              </Badge>
            ) : (
              <Badge variant="outline">Results not released</Badge>
            )
          )}
          {canGrade && questions.length > 0 && !released && (
            <Button size="sm" onClick={() => setConfirmRelease(true)}>Release results</Button>
          )}
          {canGrade && questions.length > 0 && !locked && !editing && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Edit questions</Button>
          )}
        </div>
      </div>

      {canGrade && !locked && (editing || questions.length === 0) ? (
        <QuestionEditor
          initial={questions}
          onSave={async qs => { await saveQuestions(qs); setEditing(false); }}
          onCancel={questions.length ? () => setEditing(false) : undefined}
        />
      ) : (
        <>
          {locked && canGrade && (
            <p className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="h-3.5 w-3.5" />Questions are locked because students have already submitted.
            </p>
          )}
          <ol className="space-y-3">
            {questions.map(q => (
              <li key={q.id} className="rounded-lg bg-muted/40 p-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-sm font-medium whitespace-pre-wrap">{q.position}. {q.prompt}</p>
                  <span className="text-xs text-muted-foreground whitespace-nowrap">{q.points} pt{q.points === 1 ? '' : 's'}</span>
                </div>
                <p className="text-xs text-muted-foreground">{QUESTION_TYPE_LABELS[q.question_type]}</p>
                <AnswerKey question={q} />
              </li>
            ))}
          </ol>
        </>
      )}

      <Dialog open={confirmRelease} onOpenChange={setConfirmRelease}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Release results?</DialogTitle>
            <DialogDescription>
              Students who have submitted will see their score, the correct answers and your feedback.
              Anyone who hasn't submitted yet will no longer be able to, so the answers can't be passed on.
              Submissions you haven't finished marking will be released as soon as you mark them.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmRelease(false)}>Cancel</Button>
            <Button onClick={handleRelease} disabled={releasing}>
              {releasing && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}Release results
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function QuizSubmissionAnswers({ submission, questions, marks, canGrade, markAnswer }: {
  submission: any;
  questions: QuizQuestion[];
  marks: any[];
  canGrade: boolean;
  markAnswer: (submissionId: string, questionId: string, points: number) => Promise<void>;
}) {
  const [pending, setPending] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const markFor = (questionId: string) => marks.find(m => m.submission_id === submission.id && m.question_id === questionId);
  const awarded = questions.reduce((sum, q) => sum + (markFor(q.id)?.points_awarded ?? 0), 0);
  const unmarked = questions.filter(q => !markFor(q.id)).length;
  const total = questions.reduce((sum, q) => sum + q.points, 0);

  const save = async (questionId: string) => {
    const value = pending[questionId];
    if (value == null || value.trim() === '') return;
    setSavingId(questionId);
    try {
      await markAnswer(submission.id, questionId, Number(value));
      setPending(p => { const { [questionId]: _, ...rest } = p; return rest; });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="mt-3 space-y-2">
      <p className="text-sm font-medium">
        {awarded} / {total} points
        {unmarked > 0 && <span className="text-warning"> · {unmarked} answer(s) to mark</span>}
      </p>
      {questions.map(q => {
        const answer = submission.answers?.[q.id];
        const mark = markFor(q.id);
        const chosen = (answer?.option_ids || []).map((id: string) => q.options.find(o => o.id === id)?.text ?? id);
        return (
          <div key={q.id} className="rounded-lg bg-muted/40 p-3 text-sm">
            <p className="font-medium whitespace-pre-wrap">{q.position}. {q.prompt}</p>
            <p className="mt-1 whitespace-pre-wrap">
              {isChoiceQuestion(q.question_type) ? chosen.join(', ') : answer?.text}
            </p>
            {isChoiceQuestion(q.question_type) && mark?.points_awarded === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Correct: {q.options.filter(o => q.correct_option_ids?.includes(o.id)).map(o => o.text).join(', ')}
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {mark ? (
                <span className={`flex items-center gap-1 text-xs ${mark.points_awarded > 0 ? 'text-success' : 'text-destructive'}`}>
                  {mark.points_awarded > 0 ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                  {mark.points_awarded} / {q.points}{mark.auto_marked ? ' (auto)' : ''}
                </span>
              ) : (
                <span className="text-xs text-warning">Not marked yet</span>
              )}
              {canGrade && (
                <>
                  <Input
                    type="number" min={0} max={q.points}
                    value={pending[q.id] ?? ''}
                    onChange={e => setPending(p => ({ ...p, [q.id]: e.target.value }))}
                    placeholder={mark ? 'Change' : 'Marks'}
                    className="h-8 w-24"
                  />
                  <Button size="sm" variant="outline" className="h-8" disabled={savingId === q.id || !pending[q.id]?.trim()} onClick={() => save(q.id)}>
                    {savingId === q.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Save'}
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SubmissionList({ assignmentId, canGrade, maxScore, quiz }: {
  assignmentId: string;
  canGrade: boolean;
  maxScore?: number | null;
  quiz?: { questions: QuizQuestion[]; marks: any[]; markAnswer: (s: string, q: string, p: number) => Promise<void> } | null;
}) {
  const { submissions, loading, gradeSubmission, saveFeedback } = useSubmissions(assignmentId);
  const [feedbackDraft, setFeedbackDraft] = useState<{ id: string; text: string } | null>(null);
  const [grading, setGrading] = useState<{ id: string; grade: string; feedback: string; score: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const handleGrade = async () => {
    if (!grading) return;
    setSaving(true);
    try {
      const scoreNum = grading.score.trim() ? Number(grading.score) : null;
      await gradeSubmission(grading.id, grading.grade, grading.feedback, scoreNum);
      toast.success('Submission graded');
      setGrading(null);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;

  return (
    <div className="space-y-3">
      {submissions.map((submission: any) => (
        <div key={submission.id} className="rounded-lg border border-border p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-medium">{submission.profiles?.full_name || 'Student'}</p>
              <p className="text-xs text-muted-foreground">{submission.profiles?.email || 'No email'}</p>
              {submission.submitted_at && (
                <p className="text-xs text-muted-foreground mt-1">Submitted {new Date(submission.submitted_at).toLocaleString()}</p>
              )}
            </div>
            <Badge variant={submission.status === 'graded' ? 'default' : 'secondary'} className="capitalize">{submission.status}</Badge>
          </div>

          {quiz ? (
            <>
              <QuizSubmissionAnswers submission={submission} questions={quiz.questions} marks={quiz.marks} canGrade={canGrade} markAnswer={quiz.markAnswer} />
              {feedbackDraft?.id === submission.id ? (
                <div className="mt-3 grid gap-2">
                  <Label>Feedback</Label>
                  <Textarea value={feedbackDraft.text} onChange={e => setFeedbackDraft({ ...feedbackDraft, text: e.target.value })} rows={2} />
                  <div className="flex gap-2">
                    <Button size="sm" onClick={async () => {
                      try {
                        await saveFeedback(submission.id, feedbackDraft.text);
                        toast.success('Feedback saved');
                        setFeedbackDraft(null);
                      } catch (e: any) {
                        toast.error(e.message);
                      }
                    }}>Save feedback</Button>
                    <Button size="sm" variant="ghost" onClick={() => setFeedbackDraft(null)}>Cancel</Button>
                  </div>
                </div>
              ) : (
                <>
                  {submission.feedback && <p className="mt-3 text-sm text-muted-foreground">Feedback: {submission.feedback}</p>}
                  {canGrade && (
                    <Button size="sm" variant="outline" className="mt-3" onClick={() => setFeedbackDraft({ id: submission.id, text: submission.feedback || '' })}>
                      {submission.feedback ? 'Edit feedback' : 'Add feedback'}
                    </Button>
                  )}
                </>
              )}
            </>
          ) : (<>
          {submission.submission_text && (
            <div className="mt-3 rounded-lg bg-muted/50 p-3 text-sm whitespace-pre-wrap">{submission.submission_text}</div>
          )}
          {submission.image_url && (
            <a href={submission.image_url} target="_blank" rel="noreferrer" className="mt-3 inline-block">
              <img src={submission.image_url} alt="Submission" className="max-h-48 rounded-lg border border-border object-cover" />
            </a>
          )}
          {(submission.link_url || submission.file_url) && (
            <a href={submission.link_url || submission.file_url} target="_blank" rel="noreferrer" className="mt-3 inline-block text-sm text-primary hover:underline">
              Open submitted link
            </a>
          )}

          {(submission.grade || submission.score != null) && (
            <p className="mt-3 text-sm font-medium">
              {submission.score != null && <span>Score: {submission.score}</span>}
              {submission.score != null && submission.grade && <span className="text-muted-foreground"> · </span>}
              {submission.grade && <span>Grade: {submission.grade}</span>}
              {submission.feedback && <span className="text-muted-foreground"> · {submission.feedback}</span>}
            </p>
          )}

          {canGrade && (grading?.id === submission.id ? (
            <div className="mt-3 grid gap-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label>Score{maxScore != null ? ` (out of ${maxScore})` : ''}</Label>
                  <div className="flex items-center gap-1.5 mt-1.5">
                    <Input
                      type="number"
                      min={0}
                      max={maxScore ?? undefined}
                      value={grading.score}
                      onChange={e => setGrading({ ...grading, score: e.target.value })}
                      placeholder="e.g. 85"
                    />
                    {maxScore != null && <span className="text-sm text-muted-foreground whitespace-nowrap">/ {maxScore}</span>}
                  </div>
                </div>
                <div>
                  <Label>Grade</Label>
                  <Input value={grading.grade} onChange={e => setGrading({ ...grading, grade: e.target.value })} placeholder="e.g. A, B+" className="mt-1.5" />
                </div>
              </div>
              <div>
                <Label>Feedback</Label>
                <Textarea value={grading.feedback} onChange={e => setGrading({ ...grading, feedback: e.target.value })} rows={2} className="mt-1.5" />
              </div>
              <div className="flex gap-2">
                <Button size="sm" onClick={handleGrade} disabled={saving}>{saving ? 'Saving...' : 'Save Grade'}</Button>
                <Button size="sm" variant="ghost" onClick={() => setGrading(null)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="outline" className="mt-3" onClick={() => setGrading({ id: submission.id, grade: submission.grade || '', feedback: submission.feedback || '', score: submission.score != null ? String(submission.score) : '' })}>
              Grade
            </Button>
          ))}
          </>)}
        </div>
      ))}
      {submissions.length === 0 && <p className="text-center text-muted-foreground py-10">No submissions yet</p>}
    </div>
  );
}

export default function AssignmentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user, isAdmin, isStaff } = useAuth();

  const { data, isLoading: loading } = useQuery({
    queryKey: ['assignment-detail', id, user?.id, isAdmin],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('assignments')
        .select('*')
        .eq('id', id!)
        .single();

      if (error) throw error;

      const [classroomRes, cohortRes, unitRes] = await Promise.all([
        data.classroom_id
          ? supabase.from('classrooms').select('id, name, program_id').eq('id', data.classroom_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        data.cohort_id
          ? supabase.from('cohorts').select('id, cohort_label').eq('id', data.cohort_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        data.unit_id
          ? supabase.from('units').select('id, title').eq('id', data.unit_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);

      let programName: string | null = null;
      if (classroomRes.data?.program_id) {
        const { data: program } = await supabase
          .from('programs')
          .select('program_name')
          .eq('id', classroomRes.data.program_id)
          .maybeSingle();
        programName = program?.program_name ?? null;
      }

      const assignment = {
        ...data,
        classrooms: classroomRes.data
          ? { id: classroomRes.data.id, name: classroomRes.data.name, programs: programName ? { program_name: programName } : null }
          : null,
        cohorts: cohortRes.data || null,
        units: unitRes.data || null,
      };

      let permissions = null;
      if (user?.id && data?.classroom_id && !isAdmin) {
        const { data: staffRow } = await supabase
          .from('classroom_staff')
          .select('id, staff_type, classroom_permissions(*)')
          .eq('classroom_id', data.classroom_id)
          .eq('user_id', user.id)
          .eq('status', 'active')
          .maybeSingle();

        permissions = staffRow?.classroom_permissions || null;
      }

      return { assignment, permissions };
    },
    enabled: !!id,
  });

  const assignment = data?.assignment ?? null;
  const permissions = data?.permissions ?? null;
  const canViewSubmissions = isAdmin || isStaff;
  const { data: quizData, saveQuestions, markAnswer, releaseResults } = useAssignmentQuestions(canViewSubmissions ? id! : '');
  const { submissions } = useSubmissions(canViewSubmissions ? id! : '');
  const queryClient = useQueryClient();
  const [publishing, setPublishing] = useState(false);

  const handlePublish = async () => {
    setPublishing(true);
    const { error } = await supabase.from('assignments').update({ status: 'published' }).eq('id', id!);
    setPublishing(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success('Assignment published. Students can see it now.');
    queryClient.invalidateQueries({ queryKey: ['assignment-detail', id] });
    queryClient.invalidateQueries({ queryKey: ['assignments', assignment?.classroom_id] });
  };

  if (loading) return <div className="flex justify-center py-20"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
  if (!assignment) return <div className="text-center py-20 text-muted-foreground">Assignment not found or access denied.</div>;

  const canGrade = isAdmin || Boolean(permissions?.can_create_assignments);
  const questions = quizData.questions;
  const overdue = assignment.due_date && new Date(assignment.due_date) < new Date();
  const classroom = assignment.classrooms;

  return (
    <div>
      <button
        onClick={() => navigate(-1)}
        className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
      >
        <ArrowLeft className="h-4 w-4" /> Back
      </button>

      <PageHeader
        title={assignment.title}
        description={`${classroom?.name || 'Classroom'}${classroom?.programs?.program_name ? ` · ${classroom.programs.program_name}` : ''}`}
        actions={
          <div className="flex items-center gap-2">
            <Badge variant={assignment.status === 'published' ? 'default' : 'secondary'} className="capitalize">{assignment.status}</Badge>
            {canGrade && assignment.status === 'draft' && (
              <Button size="sm" onClick={handlePublish} disabled={publishing}>
                {publishing && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}Publish
              </Button>
            )}
          </div>
        }
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 mb-6">
        <div className="rounded-lg border border-border p-4">
          <BookOpen className="h-5 w-5 text-primary mb-2" />
          <p className="text-xs text-muted-foreground">Unit</p>
          <p className="font-medium">{assignment.units?.title || 'No unit'}</p>
        </div>
        <div className="rounded-lg border border-border p-4">
          <Users className="h-5 w-5 text-primary mb-2" />
          <p className="text-xs text-muted-foreground">Cohort</p>
          <p className="font-medium">{assignment.cohorts?.cohort_label || 'All cohorts'}</p>
        </div>
        <div className="rounded-lg border border-border p-4">
          <Calendar className="h-5 w-5 text-primary mb-2" />
          <p className="text-xs text-muted-foreground">Due</p>
          <p className={`font-medium ${overdue ? 'text-destructive' : ''}`}>{assignment.due_date ? new Date(assignment.due_date).toLocaleString() : 'No due date'}</p>
        </div>
        <div className="rounded-lg border border-border p-4">
          <CheckCircle className="h-5 w-5 text-primary mb-2" />
          <p className="text-xs text-muted-foreground">Total Score</p>
          <p className="font-medium">{assignment.max_score != null ? assignment.max_score : '—'}</p>
        </div>
      </div>

      <div className="rounded-lg border border-border p-5 mb-6">
        <h3 className="font-semibold mb-3">Instructions</h3>
        {assignment.instructions ? (
          <p className="text-sm whitespace-pre-wrap leading-6">{assignment.instructions}</p>
        ) : (
          <p className="text-sm text-muted-foreground">No instructions provided.</p>
        )}
      </div>

      {canViewSubmissions && (
        <QuestionsSection
          assignment={assignment}
          questions={questions}
          submissionCount={submissions.length}
          canGrade={canGrade}
          saveQuestions={saveQuestions}
          releaseResults={releaseResults}
        />
      )}

      {canViewSubmissions && (
        <div className="rounded-lg border border-border p-5">
          <div className="flex items-center justify-between gap-3 mb-4">
            <div>
              <h3 className="font-semibold flex items-center gap-2"><ClipboardCheck className="h-4 w-4" />Submissions</h3>
              <p className="text-sm text-muted-foreground">Review{canGrade ? ' and grade' : ''} student work for this assignment.</p>
            </div>
          </div>
          <SubmissionList
            assignmentId={assignment.id}
            canGrade={canGrade}
            maxScore={assignment.max_score ?? null}
            quiz={questions.length ? { questions, marks: quizData.marks, markAnswer } : null}
          />
        </div>
      )}
    </div>
  );
}
