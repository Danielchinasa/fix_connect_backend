import { IsString, MaxLength, MinLength } from 'class-validator';

export class CreateDisputeNoteDto {
  @IsString()
  @MinLength(3, { message: 'Case note must be at least 3 characters' })
  @MaxLength(1000)
  note!: string;
}
