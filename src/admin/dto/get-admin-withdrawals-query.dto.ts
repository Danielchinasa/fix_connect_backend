import { IsEnum, IsOptional } from 'class-validator';
import { WithdrawalStatus } from '@prisma/client';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class GetAdminWithdrawalsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(WithdrawalStatus)
  status?: WithdrawalStatus;
}
