/** File and source-time facts from a settled media read. */
import { FileTypeIcon, fileSizeText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MediaCardModel, SourceSpan } from '../models/media-card-model.ts'
import css from './ToolRow.module.css'

function seconds(span: SourceSpan) {
  return { start: span.start / 1000, end: span.end / 1000 }
}

/**
 * Show each saved attachment beside the source interval and tracks it represents.
 * @param props - Validated result metadata and the conversation translator.
 * @returns One file tile per recorded occurrence, in request order.
 */
export function MediaCard({ media, t }: { media: MediaCardModel; t: TranslateNS<'conversation'> }) {
  return <div className={css.mediaBody}>
    {media.files.map(({ attachment, kind, mediaType, clip }, index) => (
      <div key={clip ? `clip:${clip.index}` : `${attachment.attachmentId}:${index}`} className={css.mediaFile}
        data-media-kind={kind} title={attachment.name}>
        <FileTypeIcon path={attachment.name} className={css.mediaIcon} />
        <div className={css.mediaContent}>
          {clip && <span className={css.clipTitle}>{t('row.mediaClip', { index: clip.index, ...seconds(clip.requested) })}</span>}
          <span className={css.mediaName}>{attachment.name}</span>
          <span className={css.mediaFacts}>
            {[t(kind === 'video' ? 'row.mediaVideo' : 'row.mediaAudio'), mediaType, fileSizeText(attachment.bytes)]
              .filter(Boolean).join(' · ')}
          </span>
          {clip && <div className={css.clipDetails}>
            {(clip.actual.start !== clip.video.start || clip.actual.end !== clip.video.end)
              && <div>{t('row.mediaCoverage', seconds(clip.actual))}</div>}
            <div>{t('row.mediaVideoTrack', { stream: clip.video.stream, ...seconds(clip.video), width: clip.width, height: clip.height })}</div>
            <div>{clip.audio === null ? t('row.mediaNoAudio') : t('row.mediaAudioTrack', { stream: clip.audio.stream, ...seconds(clip.audio) })}</div>
            <div>{clip.processing}</div>
          </div>}
        </div>
      </div>
    ))}
    <div className={css.imageMeta}>
      <div>{media.path}</div>
      {media.sourceDurationMs !== undefined && <div>{t('row.mediaDuration', { duration: media.sourceDurationMs / 1000 })}</div>}
    </div>
    {media.extraText !== null && <div className={css.imageExtra}>{media.extraText}</div>}
  </div>
}
